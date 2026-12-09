// PeerLoom — signs the user out (for real) while playing the shared animation.
// Loaded on demand by js/a11y.js the first time a sign-out button is pressed.
import { supabase } from './supabaseClient.js';
import { playLogout } from './logout-animation.js';

async function signOutEverywhere() {
  const { error } = await supabase.auth.signOut();
  if (error) {
    // Server unreachable: still end the session in this browser.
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

export async function runLogout({ redirect = 'login.html' } = {}) {
  const name = await currentName();
  try {
    await playLogout({ signOut: signOutEverywhere, name, redirect });
  } catch (err) {
    const e = new Error('Sign-out failed');
    e.__plSignOutFailed = true;
    e.cause = err;
    throw e;
  }
}