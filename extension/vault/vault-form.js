/**
 * PrivSight — vault passphrase forms (vault/vault-form.js)
 *
 * Used only on PrivSight's own extension pages (vault/unlock.html and
 * profile/profile.html). Those pages can't be scripted by websites or other
 * extensions, so the passphrase is typed somewhere nothing else can read it.
 * The passphrase goes straight to the background worker and is never stored.
 *
 *   PrivSightVaultForm.mount(container, { mode: 'setup' | 'unlock' | 'change', site, reason, legacy, onDone })
 *   PrivSightVaultForm.send(message) -> Promise<response>
 */
(() => {
  'use strict';

  const Crypto = globalThis.PrivSightVaultCrypto;

  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => resolve(chrome.runtime.lastError || !resp ? { ok: false, error: 'failed' } : resp));
    } catch (_) {
      resolve({ ok: false, error: 'failed' });
    }
  });

  const EYE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.9 9.9 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (v == null) return;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node && !k.includes('-')) node[k] = v;
      else node.setAttribute(k, v);
    });
    children.forEach((c) => { if (c != null) node.append(c); });
    return node;
  }

  let uid = 0;
  function passField(label, autocomplete) {
    const id = `vf-pass-${(uid += 1)}`;
    const input = el('input', { type: 'password', id, autocomplete, spellcheck: false, required: true, 'autocapitalize': 'off' });
    const eye = el('button', { type: 'button', className: 'pf-eye', title: 'Show passphrase', 'aria-label': 'Show passphrase' });
    eye.innerHTML = EYE;   // static icon markup only
    eye.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.innerHTML = show ? EYE_OFF : EYE;
      eye.title = show ? 'Hide passphrase' : 'Show passphrase';
      eye.setAttribute('aria-label', eye.title);
    });
    const wrap = el('label', { className: 'pf-field', for: id },
      el('span', { text: label }),
      el('span', { className: 'pf-secret' }, input, eye));
    return { wrap, input };
  }

  const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

  /** Disables `button` for `ms`, showing a countdown in `error`. */
  function cooldown(button, error, ms, prefix) {
    const until = Date.now() + ms;
    const label = button.dataset.label || button.textContent;
    button.dataset.label = label;
    button.disabled = true;
    const tick = () => {
      const left = until - Date.now();
      if (left <= 0 || !button.isConnected) {
        button.disabled = false;
        if (error.isConnected && error.dataset.cooldown) { error.textContent = ''; delete error.dataset.cooldown; }
        return;
      }
      error.dataset.cooldown = '1';
      error.textContent = `${prefix}Too many tries: wait ${seconds(left)} s.`;
      setTimeout(tick, 250);
    };
    tick();
  }

  function errorText(resp) {
    switch (resp.error) {
      case 'wrong': return 'Wrong passphrase.';
      case 'weak': return resp.message || 'Choose a stronger passphrase.';
      case 'exists': return 'A vault already exists. Unlock it instead.';
      case 'no_vault': return 'There is no vault yet.';
      default: return 'Something went wrong. Please try again.';
    }
  }

  function strengthLine(input, out) {
    const update = () => {
      const v = input.value;
      if (!v) { out.textContent = ''; out.className = 'vf-strength'; return; }
      const c = Crypto.checkPassphrase(v);
      out.className = `vf-strength is-${c.ok ? c.strength : 'weak'}`;
      out.textContent = c.ok ? `Strength: ${c.strength}${c.strength === 'fair' ? ' (longer is better, e.g. four random words)' : ''}` : c.reason;
    };
    input.addEventListener('input', update);
  }

  function resetLink(onDone) {
    return el('button', {
      type: 'button', className: 'vf-link', text: 'Forgot your passphrase?',
      onclick: async () => {
        const sure = confirm('Without the passphrase, saved logins cannot be decrypted by anyone, including PrivSight.\n\n'
          + 'Reset deletes the vault and every saved login so you can start again. Continue?');
        if (!sure) return;
        await send({ type: 'VAULT_RESET' });
        onDone && onDone('reset');
      },
    });
  }

  function mountUnlock(container, { site, reason, onDone }) {
    const pass = passField('Passphrase', 'off');
    const error = el('p', { className: 'pf-error', role: 'alert' });
    const button = el('button', { type: 'submit', className: 'pf-btn pf-btn--primary vf-wide', text: 'Unlock' });
    const why = reason === 'save'
      ? `Unlock to save the new login${site ? ` for ${site}` : ''}.`
      : site ? `${site} wants to fill a saved login.` : 'Enter your passphrase to use your saved logins.';
    const form = el('form', { className: 'vf-form', autocomplete: 'off' },
      el('h2', { text: 'Unlock your vault' }),
      el('p', { className: 'vf-why', text: why }),
      pass.wrap, error, button, resetLink(onDone));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (button.disabled) return;
      error.textContent = '';
      button.disabled = true;
      button.textContent = 'Unlocking…';
      const resp = await send({ type: 'VAULT_UNLOCK', passphrase: pass.input.value });
      button.textContent = 'Unlock';
      button.disabled = false;
      if (resp.ok) { pass.input.value = ''; onDone && onDone('unlocked'); return; }
      pass.input.select();
      if (resp.retryInMs > 0) cooldown(button, error, resp.retryInMs, resp.error === 'wrong' ? 'Wrong passphrase. ' : '');
      else error.textContent = errorText(resp);
    });
    container.replaceChildren(form);
    send({ type: 'VAULT_STATUS' }).then((s) => { if (s.retryInMs > 0) cooldown(button, error, s.retryInMs, ''); });
    setTimeout(() => pass.input.focus(), 50);
  }

  function mountSetup(container, { site, reason, legacy, onDone }) {
    const pass = passField('New passphrase', 'new-password');
    const again = passField('Type it again', 'new-password');
    const strength = el('p', { className: 'vf-strength', 'aria-live': 'polite' });
    strengthLine(pass.input, strength);
    const error = el('p', { className: 'pf-error', role: 'alert' });
    const button = el('button', { type: 'submit', className: 'pf-btn pf-btn--primary vf-wide', text: 'Create vault' });
    const intro = reason === 'save'
      ? `Set a passphrase to save the login${site ? ` for ${site}` : ''}. Your saved passwords are encrypted with it.`
      : 'Your saved passwords are encrypted with this passphrase. It is never stored or sent anywhere.';
    const form = el('form', { className: 'vf-form', autocomplete: 'off' },
      el('h2', { text: 'Create your vault' }),
      el('p', { className: 'vf-why', text: intro }),
      legacy ? el('p', { className: 'vf-note', text: `${legacy} saved login${legacy === 1 ? ' is' : 's are'} stored without encryption right now. They will be encrypted as soon as you create the vault.` }) : null,
      pass.wrap, strength, again.wrap,
      el('p', { className: 'vf-warn', text: 'If you forget this passphrase, your saved logins cannot be recovered, not even by PrivSight.' }),
      error, button);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.textContent = '';
      const check = Crypto.checkPassphrase(pass.input.value);
      if (!check.ok) { error.textContent = check.reason; pass.input.focus(); return; }
      if (pass.input.value !== again.input.value) { error.textContent = 'The two passphrases are different.'; again.input.focus(); return; }
      button.disabled = true;
      button.textContent = 'Encrypting…';
      const resp = await send({ type: 'VAULT_SETUP', passphrase: pass.input.value });
      button.disabled = false;
      button.textContent = 'Create vault';
      if (resp.ok) { pass.input.value = ''; again.input.value = ''; onDone && onDone('created', resp); return; }
      error.textContent = errorText(resp);
    });
    container.replaceChildren(form);
    setTimeout(() => pass.input.focus(), 50);
  }

  function mountChange(container, { onDone }) {
    const old = passField('Current passphrase', 'off');
    const pass = passField('New passphrase', 'new-password');
    const again = passField('Type the new one again', 'new-password');
    const strength = el('p', { className: 'vf-strength', 'aria-live': 'polite' });
    strengthLine(pass.input, strength);
    const error = el('p', { className: 'pf-error', role: 'alert' });
    const button = el('button', { type: 'submit', className: 'pf-btn pf-btn--primary', text: 'Change passphrase' });
    const cancel = el('button', { type: 'button', className: 'pf-btn pf-btn--ghost', text: 'Cancel', onclick: () => onDone && onDone('cancel') });
    const form = el('form', { className: 'vf-form vf-form--inline', autocomplete: 'off' },
      old.wrap, pass.wrap, strength, again.wrap, error, el('div', { className: 'pf-actions' }, button, cancel));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (button.disabled) return;
      error.textContent = '';
      const check = Crypto.checkPassphrase(pass.input.value);
      if (!check.ok) { error.textContent = check.reason; return; }
      if (pass.input.value !== again.input.value) { error.textContent = 'The two new passphrases are different.'; return; }
      button.disabled = true;
      button.textContent = 'Re-encrypting…';
      const resp = await send({ type: 'VAULT_CHANGE', oldPassphrase: old.input.value, newPassphrase: pass.input.value });
      button.disabled = false;
      button.textContent = 'Change passphrase';
      if (resp.ok) { onDone && onDone('changed'); return; }
      if (resp.retryInMs > 0) cooldown(button, error, resp.retryInMs, resp.error === 'wrong' ? 'Current passphrase is wrong. ' : '');
      else error.textContent = resp.error === 'wrong' ? 'Current passphrase is wrong.' : errorText(resp);
    });
    container.replaceChildren(form);
    setTimeout(() => old.input.focus(), 50);
  }

  function mount(container, opts) {
    if (opts.mode === 'setup') mountSetup(container, opts);
    else if (opts.mode === 'change') mountChange(container, opts);
    else mountUnlock(container, opts);
  }

  globalThis.PrivSightVaultForm = Object.freeze({ mount, send });
})();
