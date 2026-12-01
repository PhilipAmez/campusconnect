// PeerLoom — profile page "Account" actions (Sign out + Delete account).
//
// Add ONE line to profile.html, just before </body>:
//     <script type="module" src="js/profile-account.js"></script>
//
// What it does
//  * Fixes the mobile bug where the pinned Sign Out button was cut off or
//    hidden under the bottom navigation: the drawer now uses the real visible
//    height (dvh), sits above the bottom nav, and the account buttons are the
//    last items of the scrolling settings list, so they can always be reached.
//  * Replaces the old pinned Sign Out block (hidden, not deleted — if this file
//    ever fails to load, the old button is still there).
//  * Adds a "Delete account" danger zone with a type-DELETE confirmation that
//    calls the database function delete_my_account (only ever deletes the
//    signed-in user's own account).
//  * Plays the shared 3D animation for both actions.

import { supabase } from './supabaseClient.js';
import { playLogout } from './logout-animation.js';

const STYLE_ID = 'pl-acct-style';

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
  /* real visible height on phones + above the bottom nav */
  .settings-drawer { max-height: 100vh; max-height: 100dvh; }
  @media (max-width: 768px) {
    .settings-drawer { height: 100vh; height: 100dvh; z-index: 3000; }
  }
  .settings-drawer .drawer-content { overscroll-behavior: contain; -webkit-overflow-scrolling: touch;
    padding-bottom: calc(2rem + env(safe-area-inset-bottom, 0px)); }
  .settings-logout-section { display: none !important; }

  .pl-acct { margin-top: .5rem; }
  .pl-acct-title { font-size: .8rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
    color: var(--text-secondary, #64748b); margin: 0 0 .75rem; }
  .pl-acct-btn { width: 100%; display: flex; align-items: center; justify-content: center; gap: .65rem;
    min-height: 48px; padding: .8rem 1.25rem; border-radius: 12px; font-size: .95rem; font-weight: 600; cursor: pointer;
    font-family: inherit; transition: transform .15s ease, box-shadow .15s ease, background .15s ease, color .15s ease; }
  .pl-acct-btn svg { width: 18px; height: 18px; flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 2;
    stroke-linecap: round; stroke-linejoin: round; }
  .pl-acct-out { background: rgba(124,58,237,.10); color: var(--primary, #7c3aed); border: 1px solid rgba(124,58,237,.3); }
  .pl-acct-out:hover { background: var(--primary, #7c3aed); color: #fff; transform: translateY(-1px); box-shadow: 0 6px 18px rgba(124,58,237,.35); }
  .pl-danger { margin-top: 1.25rem; padding: 1rem; border-radius: 14px; border: 1px solid rgba(239,68,68,.35);
    background: rgba(239,68,68,.06); }
  .pl-danger h4 { margin: 0 0 .35rem; font-size: .95rem; color: var(--danger, #ef4444); }
  .pl-danger p { margin: 0 0 .85rem; font-size: .85rem; line-height: 1.5; color: var(--text-secondary, #64748b); }
  .pl-acct-del { background: transparent; color: var(--danger, #ef4444); border: 1px solid rgba(239,68,68,.55); }
  .pl-acct-del:hover { background: var(--danger, #ef4444); color: #fff; transform: translateY(-1px); box-shadow: 0 6px 18px rgba(239,68,68,.35); }
  .pl-acct-msg { margin: .6rem 0 0; font-size: .85rem; color: var(--danger, #ef4444); display: none; }

  .pl-dm { position: fixed; inset: 0; z-index: 2147482000; display: none; align-items: center; justify-content: center;
    padding: 20px; background: rgba(8,6,18,.66); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
  .pl-dm.open { display: flex; }
  .pl-dm-card { width: 100%; max-width: 400px; max-height: calc(100dvh - 40px); overflow-y: auto;
    background: var(--bg-primary, #fff); color: var(--text-primary, #1f2937); border: 1px solid var(--border, #e5e7eb);
    border-radius: 18px; padding: 1.5rem; box-shadow: 0 24px 70px rgba(0,0,0,.4); animation: pl-dm-in .25s ease; }
  .pl-dm-icon { width: 52px; height: 52px; border-radius: 50%; margin: 0 auto 1rem; display: flex; align-items: center;
    justify-content: center; background: rgba(239,68,68,.12); color: var(--danger, #ef4444); }
  .pl-dm-icon svg { width: 26px; height: 26px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  .pl-dm h3 { text-align: center; margin: 0 0 .5rem; font-size: 1.2rem; }
  .pl-dm p, .pl-dm li { font-size: .88rem; line-height: 1.5; color: var(--text-secondary, #64748b); }
  .pl-dm ul { margin: .5rem 0 1rem; padding-left: 1.1rem; }
  .pl-dm label { display: block; font-size: .85rem; font-weight: 600; margin: .9rem 0 .4rem; }
  .pl-dm input { width: 100%; box-sizing: border-box; padding: .75rem .9rem; border-radius: 10px; font-size: 1rem;
    border: 1px solid var(--border, #d1d5db); background: var(--bg-secondary, transparent); color: inherit; letter-spacing: .08em; }
  .pl-dm input:focus { outline: 2px solid var(--danger, #ef4444); outline-offset: 1px; }
  .pl-dm-actions { display: flex; gap: .6rem; margin-top: 1.1rem; }
  .pl-dm-actions .pl-acct-btn { min-height: 46px; padding: .7rem .9rem; white-space: nowrap; }
  .pl-dm-cancel { background: transparent; color: inherit; border: 1px solid var(--border, #d1d5db); }
  .pl-dm-go { background: var(--danger, #ef4444); color: #fff; border: 1px solid var(--danger, #ef4444); }
  .pl-dm-go:disabled { opacity: .45; cursor: not-allowed; }
  .pl-dm-err { margin: .7rem 0 0; font-size: .85rem; color: var(--danger, #ef4444); display: none; }
  @keyframes pl-dm-in { from { opacity: 0; transform: translateY(12px) scale(.97); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .pl-dm-card { animation: none; } .pl-acct-btn { transition: none; } }`;
  document.head.appendChild(s);
}

const ICON_OUT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
const ICON_WARN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5"/><path d="M12 18h.01"/></svg>';

// Ends the session for real. If the server cannot be reached the session would
// otherwise stay in this browser, so fall back to clearing it locally.
async function signOutEverywhere() {
  const { error } = await supabase.auth.signOut();
  if (error) {
    const local = await supabase.auth.signOut({ scope: 'local' });
    if (local.error) throw local.error;
  }
  try { localStorage.removeItem('peerloom-theme'); } catch (_) { /* ignore */ }
}

async function currentName() {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const u = session && session.user;
    if (!u) return '';
    const m = u.user_metadata || {};
    return m.full_name || m.name || (u.email ? u.email.split('@')[0] : '');
  } catch (_) { return ''; }
}

function friendlyDeleteError(err) {
  const msg = String((err && err.message) || err || '');
  if (/owns_groups/i.test(msg)) return 'You still own a group that has other members. Delete the group or hand it over first, then try again.';
  if (/staff_account/i.test(msg)) return 'Staff accounts cannot be deleted here. Please contact the PeerLoom owner.';
  if (/not signed in/i.test(msg)) return 'Your session has expired. Please sign in again and retry.';
  if (/failed to fetch|network|load failed/i.test(msg)) return 'We could not reach the server. Check your connection and try again.';
  return 'We could not delete your account. Please try again, or contact support if it keeps happening.';
}

function buildModal() {
  const m = document.createElement('div');
  m.className = 'pl-dm';
  m.setAttribute('role', 'dialog');
  m.setAttribute('aria-modal', 'true');
  m.setAttribute('aria-labelledby', 'plDmTitle');
  m.innerHTML = `
    <div class="pl-dm-card">
      <div class="pl-dm-icon">${ICON_WARN}</div>
      <h3 id="plDmTitle">Delete your account?</h3>
      <p>This is permanent and cannot be undone. We will delete:</p>
      <ul>
        <li>Your profile, posts and comments</li>
        <li>Your messages, quiz attempts and results</li>
        <li>Your membership and payment records</li>
      </ul>
      <p>If you own a group with other members, hand it over or delete it first.</p>
      <label for="plDmInput">Type <strong>DELETE</strong> to confirm</label>
      <input id="plDmInput" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="DELETE">
      <div class="pl-dm-err" id="plDmErr" role="alert"></div>
      <div class="pl-dm-actions">
        <button type="button" class="pl-acct-btn pl-dm-cancel" id="plDmCancel">Cancel</button>
        <button type="button" class="pl-acct-btn pl-dm-go" id="plDmGo" disabled>Delete forever</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  return m;
}

function init() {
  const content = document.querySelector('#settingsDrawer .drawer-content');
  if (!content || content.querySelector('.pl-acct')) return;
  injectStyle();

  const sec = document.createElement('div');
  sec.className = 'pl-acct';
  sec.innerHTML = `
    <div class="section-divider"></div>
    <h3 class="pl-acct-title">Account</h3>
    <button type="button" class="pl-acct-btn pl-acct-out" id="plSignOut">${ICON_OUT}<span>Sign out</span></button>
    <div class="pl-acct-msg" id="plAcctMsg" role="alert"></div>
    <div class="pl-danger">
      <h4>Danger zone</h4>
      <p>Permanently delete your PeerLoom account and the data that goes with it.</p>
      <button type="button" class="pl-acct-btn pl-acct-del" id="plDeleteBtn">${ICON_TRASH}<span>Delete account</span></button>
    </div>`;
  content.appendChild(sec);

  const msg = sec.querySelector('#plAcctMsg');
  const showMsg = (t) => { msg.textContent = t; msg.style.display = t ? 'block' : 'none'; };

  sec.querySelector('#plSignOut').addEventListener('click', async () => {
    showMsg('');
    try {
      await playLogout({ signOut: signOutEverywhere, name: await currentName(), redirect: 'login.html?message=logged_out' });
    } catch (err) {
      console.error('Sign-out failed:', err);
      showMsg('Could not sign out. Please check your connection and try again.');
    }
  });

  // ---- delete account ----
  const modal = buildModal();
  const input = modal.querySelector('#plDmInput');
  const go = modal.querySelector('#plDmGo');
  const err = modal.querySelector('#plDmErr');
  const open = () => { err.style.display = 'none'; input.value = ''; go.disabled = true; modal.classList.add('open'); setTimeout(() => input.focus(), 50); };
  const close = () => modal.classList.remove('open');

  sec.querySelector('#plDeleteBtn').addEventListener('click', open);
  modal.querySelector('#plDmCancel').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('open')) close(); });
  input.addEventListener('input', () => { go.disabled = input.value.trim() !== 'DELETE'; });

  go.addEventListener('click', async () => {
    if (input.value.trim() !== 'DELETE') return;
    go.disabled = true;
    err.style.display = 'none';
    try {
      await playLogout({
        name: await currentName(),
        redirect: 'index.html',
        title: 'Deleting your account',
        sub: 'Removing your data',
        doneTitle: 'Account deleted',
        doneSub: 'Your account and data have been removed.',
        minMs: 2000,
        signOut: async () => {
          const { error } = await supabase.rpc('delete_my_account', { p_confirm: 'DELETE' });
          if (error) throw error;
          // The account is gone; clear this browser's copy of the session.
          try { await supabase.auth.signOut({ scope: 'local' }); } catch (_) { /* already invalid */ }
          try { localStorage.removeItem('peerloom-theme'); } catch (_) { /* ignore */ }
        },
      });
    } catch (e) {
      console.error('Delete account failed:', e);
      err.textContent = friendlyDeleteError(e);
      err.style.display = 'block';
      go.disabled = input.value.trim() !== 'DELETE';
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();