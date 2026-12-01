/*
 * "Google Calendar" card on the settings page: connect / disconnect.
 * Talks to background/google.js (GOOGLE_* messages, accepted from PrivSight's
 * own pages only). The token itself never reaches this page.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => resolve(chrome.runtime.lastError || !resp ? { ok: false, error: 'failed' } : resp));
    } catch (_) {
      resolve({ ok: false, error: 'failed' });
    }
  });

  const ERRORS = {
    not_configured: 'Google rejected the setup: check the Web application client ID in manifest.json and its redirect URI (see GOOGLE_SETUP.md).',
    needs_interaction: 'Your Google sign-in has expired. Connect again.',
    cancelled: 'Sign-in was cancelled or blocked. While PrivSight is in testing, only accounts added as test users can sign in.',
    missing_scopes: 'Both permissions are needed (see busy times, add events). Connect again and keep both ticked.',
  };

  function show({ configured, connected }) {
    const badge = $('pf-google-badge');
    $('pf-google-connect').hidden = !configured || connected;
    $('pf-google-disconnect').hidden = !connected;
    if (!configured) {
      badge.className = 'pf-vault-badge is-none';
      badge.textContent = 'Not set up';
      $('pf-google-text').textContent = 'Add the OAuth client ID to manifest.json to turn this on.';
    } else if (connected) {
      badge.className = 'pf-vault-badge is-open';
      badge.textContent = 'Connected';
      $('pf-google-text').textContent = 'The agent can check when you are free and add events you approve.';
    } else {
      badge.className = 'pf-vault-badge is-locked';
      badge.textContent = 'Not connected';
      $('pf-google-text').textContent = 'Connect to let the agent find free times and add bookings to your calendar.';
    }
  }

  async function refresh() {
    const s = await send({ type: 'GOOGLE_STATUS' });
    show({ configured: Boolean(s.configured), connected: Boolean(s.connected) });
  }

  async function act(type, button) {
    $('pf-google-error').textContent = '';
    button.disabled = true;
    const resp = await send({ type });
    button.disabled = false;
    if (!resp.ok) $('pf-google-error').textContent = ERRORS[resp.error] || 'Something went wrong. Please try again.';
    await refresh();
  }

  if (!$('pf-google')) return;
  $('pf-google-connect').addEventListener('click', (e) => act('GOOGLE_CONNECT', e.currentTarget));
  $('pf-google-disconnect').addEventListener('click', (e) => {
    if (!confirm('Disconnect Google Calendar? PrivSight will revoke its access.')) return;
    act('GOOGLE_DISCONNECT', e.currentTarget);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.privsightGoogle) refresh();
  });
  refresh();
})();
