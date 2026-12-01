/*
 * The vault's unlock window. Opened by the background worker when a page needs
 * a saved password (or a new login should be saved) while the vault is locked.
 * ?site= and ?reason= only change the wording; nothing here trusts them.
 */
(() => {
  'use strict';

  const { mount, send } = globalThis.PrivSightVaultForm;
  const params = new URLSearchParams(location.search);
  const site = (params.get('site') || '').replace(/[^\w.:-]/g, '').slice(0, 120);
  const reason = params.get('reason') === 'save' ? 'save' : 'fill';
  const box = document.getElementById('vu-form');

  function done(text) {
    const lock = document.querySelector('.vu-lock');
    if (lock) lock.hidden = true;
    const wrap = document.createElement('div');
    wrap.className = 'vu-done';
    const icon = document.createElement('div');
    icon.className = 'vu-lock';
    icon.textContent = '✓';
    const p = document.createElement('p');
    p.textContent = text;
    wrap.append(icon, p);
    box.replaceChildren(wrap);
    setTimeout(() => window.close(), 900);
  }

  async function show() {
    const status = await send({ type: 'VAULT_STATUS' });
    if (status.ok && status.exists && status.unlocked) { done('Your vault is already unlocked.'); return; }
    mount(box, {
      mode: status.ok && status.exists ? 'unlock' : 'setup',
      site, reason, legacy: status.legacy || 0,
      onDone: (what) => {
        if (what === 'reset') { show(); return; }
        done(what === 'created' ? 'Vault created and unlocked.' : 'Vault unlocked.');
      },
    });
  }

  show();
})();
