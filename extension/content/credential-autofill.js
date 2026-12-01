/**
 * PrivSight — Saved-login autofill (content/credential-autofill.js)
 *
 * On a login page of a site with saved logins:
 *   - one account with Autofill on  -> filled straight away (no question)
 *   - several accounts              -> the account picker opens on the field
 *   - Autofill off                  -> the PrivSight key in the field opens the picker
 *   - Auto-submit on (that login)   -> the form is submitted once, after a
 *                                      successful fill, if its submit control is clear
 *
 * Credentials come from the background worker, which only returns logins
 * saved for this exact origin. Values are typed in with a short animation,
 * never logged, and never sent to the PrivSight backend.
 */
(() => {
  'use strict';

  if (typeof window.__PRIVSIGHT_CRED_CLEANUP__ === 'function') {
    try { window.__PRIVSIGHT_CRED_CLEANUP__(); } catch (_) {}
  }
  if (window.top !== window || !chrome.runtime?.id || !/^https?:$/.test(location.protocol)) return;

  const HOST_ID = 'privsight-cred-host';
  const SUBMIT_COOLDOWN_MS = 8000;
  const TEXT_TYPES = new Set(['text', 'email', 'tel', '']);
  const USER_HINT = /\b(?:user(?:name)?|e-?mail|login|log in|sign in|account|identifier|phone|mobile|userid|user id|loginfmt)\b/i;
  const USER_NAMES = /^(?:identifier|username|user_?name|user|login|login_?id|email|e-?mail|userid|loginfmt|session\[username_or_email\]|j_username)$/i;
  const SUBMIT_LABEL = /^(?:log ?in|sign ?in|login|signin|continue|next|submit|go|enter)(?:\s*(?:→|›|>))?$/i;
  const PAGE_LOGIN_HINT = /\b(?:log ?in|sign ?in|login|signin|account)\b/i;

  let accounts = null;            // [{ id, username, autofill, autoSubmit }] for this origin (no passwords)
  let vaultLocked = false;        // passwords are encrypted and the vault is locked
  let pendingFill = null;         // account to fill once the vault is unlocked
  let loading = null;
  let current = null;             // the login form found on the page
  let lastAccountId = null;       // account used on this page (two-step logins)
  let lastSubmitAt = 0;
  let filling = false;
  let userTyping = false;         // the user typed while a fill was running: hands off
  const handled = new WeakSet();  // fields already auto-processed
  const cleanups = [];

  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => resolve(chrome.runtime.lastError ? null : resp));
    } catch (_) {
      resolve(null);
    }
  });

  // ── Finding the login form ──────────────────────────────────
  function usable(el) {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return false;
    if (el.closest('[aria-hidden="true"], [hidden]')) return false;
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  }

  const describe = (el) => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.autocomplete,
    ...Array.from(el.labels || [], (l) => l.textContent)].join(' ');

  const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  /** The form, or the nearest container that holds the password field and its username field. */
  function scopeOf(field) {
    if (field.form) return field.form;
    let el = field.parentElement;
    for (let depth = 0; el && depth < 7; depth += 1, el = el.parentElement) {
      if (el.querySelectorAll('input').length > 1 || el.querySelector('button, [role="button"], input[type="submit"]')) return el;
    }
    return field.parentElement || document.body;
  }

  function usernameFieldIn(scope, password) {
    let best = null;
    let bestScore = 0;
    for (const el of scope.querySelectorAll('input')) {
      if (el === password || !usable(el) || !TEXT_TYPES.has(el.type)) continue;
      if (password && !before(el, password)) continue;
      const text = describe(el);
      if (/\b(?:search|captcha|otp|code|coupon|promo)\b/i.test(text)) continue;
      let score = 1;
      if (/\b(?:username|email)\b/i.test(el.autocomplete)) score += 4;
      if (el.type === 'email') score += 2;
      if (USER_NAMES.test(el.name || '') || USER_NAMES.test(el.id || '')) score += 3;
      if (USER_HINT.test(text)) score += 2;
      if (score >= bestScore) { best = el; bestScore = score; }   // later (closer to the password) wins ties
    }
    return best;
  }

  function findLogin() {
    const passwords = Array.from(document.querySelectorAll('input[type="password"]')).filter(usable);
    for (const password of passwords) {
      const scope = scopeOf(password);
      const inScope = Array.from(scope.querySelectorAll('input[type="password"]')).filter(usable);
      // Sign-up / change-password forms (new or confirm password) are not logins
      if (inScope.length !== 1 || /new-password/.test(password.autocomplete) || /\b(?:confirm|new|repeat|retype)\b/i.test(describe(password))) continue;
      const username = usernameFieldIn(scope, password);
      return { kind: username ? 'full' : 'password', username, password, scope, form: password.form || null };
    }
    // Identifier-first logins (e.g. "Email → Next → Password")
    const pageHint = PAGE_LOGIN_HINT.test(`${location.pathname} ${document.title} ${Array.from(document.querySelectorAll('h1, h2, [role="heading"]'), (h) => h.textContent).join(' ')}`);
    for (const el of document.querySelectorAll('input')) {
      if (!usable(el) || !TEXT_TYPES.has(el.type)) continue;
      const strong = /\busername\b/.test(el.autocomplete) || USER_NAMES.test(el.name || '') || USER_NAMES.test(el.id || '');
      const emailOnLoginPage = pageHint && (el.type === 'email' || /\bemail\b/.test(el.autocomplete));
      if (strong || emailOnLoginPage) {
        const scope = scopeOf(el);
        return { kind: 'username', username: el, password: null, scope, form: el.form || null };
      }
    }
    return null;
  }

  function submitControl(login) {
    const visibleOk = (b) => b && !b.disabled && b.getClientRects().length && b.getAttribute('aria-disabled') !== 'true';
    if (login.form) {
      const explicit = Array.from(login.form.querySelectorAll('button[type="submit"], input[type="submit"], input[type="image"], button:not([type])'))
        .filter(visibleOk);
      const labelled = explicit.find((b) => SUBMIT_LABEL.test((b.textContent || b.value || '').trim())) || explicit[0];
      if (labelled) return labelled;
    }
    const scope = login.scope;
    const candidates = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]'))
      .filter(visibleOk)
      .filter((b) => {
        const label = (b.textContent || b.value || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        return label.length <= 24 && SUBMIT_LABEL.test(label);
      });
    return candidates.length === 1 ? candidates[0] : null;   // ambiguous -> not reliable
  }

  // ── Typing with a little flow ───────────────────────────────
  function setNative(el, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
  }

  async function typeInto(el, value, fx) {
    if (!el || !value) return true;
    if (userTyping) return false;
    const chars = Array.from(value);
    const step = Math.max(14, Math.min(48, 760 / chars.length));
    fx.start(el, chars.length * step);
    setNative(el, '');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    let text = '';
    for (const ch of chars) {
      if (!el.isConnected || userTyping) return false;
      text += ch;
      setNative(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      // ease in and out: quicker in the middle of the value
      const t = text.length / chars.length;
      await sleep(step * (0.7 + 0.6 * Math.abs(0.5 - t)));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('blur'));
    await sleep(60);
    fx.done(el);
    return el.value === value;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** True once every [field, value] holds its value (re-sets it up to a few times, ~1.5 s). */
  async function ensureValues(wanted) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (userTyping) return false;
      const wrong = wanted.filter(([field, value]) => field.isConnected && field.value !== value);
      if (wanted.some(([field]) => !field.isConnected)) return false;
      if (!wrong.length) {
        await sleep(attempt ? 120 : 0);
        if (wanted.every(([field, value]) => field.value === value)) return true;
        continue;
      }
      for (const [field, value] of wrong) {
        setNative(field, value);
        field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: value }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await sleep(250);
    }
    return false;
  }

  async function fillWith(accountId, login, { allowSubmit }) {
    if (filling || !login) return false;
    filling = true;
    userTyping = false;
    try {
      const account = accounts?.find((a) => a.id === accountId);
      const cred = await send({ type: 'CRED_GET', id: accountId });
      if (account && cred?.locked) {
        // Encrypted and locked: offer the unlock window, fill afterwards
        vaultLocked = true;
        pendingFill = accountId;
        openPicker(login);
        return false;
      }
      if (!account || !cred?.ok) return false;
      lastAccountId = accountId;
      closePicker();

      const wanted = [];
      if (login.username && cred.username) wanted.push([login.username, cred.username]);
      if (login.password && cred.password) wanted.push([login.password, cred.password]);
      for (const [field, value] of wanted) {
        if (field === login.username && field.value === value) continue;
        await typeInto(field, value, fx);
      }
      // Something else may touch the fields meanwhile (e.g. PrivSight's own page
      // capture briefly masks form values): repair, and only go on when they hold.
      if (!(await ensureValues(wanted))) return false;
      fx.toast(login.password || login.username, account.autoSubmit && allowSubmit ? 'Filled — signing you in…' : 'Filled from your saved login');

      if (allowSubmit && account.autoSubmit) {
        await sleep(450);   // let the page react to the new values first
        if (await ensureValues(wanted)) submit(login);
      }
      return true;
    } finally {
      filling = false;
    }
  }

  /** Submits once. Never when the submit control is unclear, or within the cooldown. */
  function submit(login) {
    if (Date.now() - lastSubmitAt < SUBMIT_COOLDOWN_MS) return false;
    if ((login.password && !login.password.value) || (login.username && !login.username.value)) return false;
    const control = submitControl(login);
    if (!control && !login.form) return false;
    lastSubmitAt = Date.now();
    if (control) control.click();
    else if (typeof login.form.requestSubmit === 'function') login.form.requestSubmit();
    else return false;
    send({ type: 'CRED_AUTO_SUBMITTED' });
    return true;
  }

  // ── Deciding what to do on this page ────────────────────────
  async function loadAccounts() {
    if (accounts) return accounts;
    loading = loading || send({ type: 'CRED_LIST' }).then((resp) => {
      accounts = resp?.ok ? resp.accounts : [];
      vaultLocked = Boolean(resp?.ok && resp.locked);
      loading = null;
      return accounts;
    });
    return loading;
  }

  /** Account for a password-only step: the one just used, or the one whose username the page shows. */
  function accountForPasswordStep() {
    if (lastAccountId && accounts.some((a) => a.id === lastAccountId)) return accounts.find((a) => a.id === lastAccountId);
    if (accounts.length === 1) return accounts[0];
    const text = (document.body?.innerText || '').toLowerCase();
    const shown = accounts.filter((a) => a.username && text.includes(a.username.toLowerCase()));
    return shown.length === 1 ? shown[0] : null;
  }

  async function scan() {
    const login = findLogin();
    current = login;
    if (!login) { hideKey(); closePicker(); return; }
    await loadAccounts();
    if (!accounts.length) { hideKey(); return; }
    showKey(login.username || login.password);

    const field = login.password || login.username;
    if (handled.has(field)) return;
    handled.add(field);

    // The user already typed a password, or a different username: leave it alone
    // (the key in the field still offers the picker)
    if (login.password && login.password.value) return;
    if (login.kind === 'username' && login.username.value) return;
    if (!accounts.some((a) => a.autofill)) return;
    // Locked vault: offer "Unlock to fill" on the field (the unlock itself
    // happens in PrivSight's own window, never on this page)
    if (vaultLocked) {
      openPicker(login);
      return;
    }

    let candidates = accounts;
    if (login.kind === 'full' && login.username.value.trim()) {
      // Username pre-filled by the site ("remember me"): only that account's password
      const typedName = login.username.value.trim().toLowerCase();
      candidates = accounts.filter((a) => a.username && a.username.trim().toLowerCase() === typedName);
      if (candidates.length !== 1) return;
    }

    if (login.kind === 'password') {
      const account = accountForPasswordStep();
      if (account?.autofill) await fillWith(account.id, login, { allowSubmit: true });
      else if (!account) openPicker(login);
      return;
    }
    if (candidates.length > 1) {
      openPicker(login);
      return;
    }
    if (candidates[0].autofill) await fillWith(candidates[0].id, login, { allowSubmit: true });
  }

  // Throttled (not debounced): pages that animate constantly still get checked
  let scanTimer = 0;
  const scheduleScan = (delay = 350) => {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scan().catch(() => {});
    }, delay);
  };

  const observer = new MutationObserver((records) => {
    if (records.some((r) => !(r.target instanceof Element && r.target.closest?.(`#${HOST_ID}`)))) scheduleScan();
  });

  // ── UI: key in the field, account picker, fill effects ──────
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;z-index:2147483645!important;overflow:visible!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      .key { position: fixed; width: 26px; height: 26px; border-radius: 8px; border: 0; padding: 0; display: none;
        place-items: center; cursor: pointer; color: #fff; background: linear-gradient(135deg, #818cf8, #a78bfa 50%, #2dd4bf);
        box-shadow: 0 2px 6px -1px rgba(10,12,24,.45); transition: transform .15s; }
      .key:hover { transform: scale(1.08); }
      .key:focus-visible { outline: 2px solid #818cf8; outline-offset: 2px; }
      .picker { position: fixed; width: 290px; display: none; border-radius: 16px; overflow: hidden; color: #f3f4fb;
        background: linear-gradient(rgba(7,8,15,.96), rgba(7,8,15,.96)) padding-box,
          linear-gradient(135deg, rgba(129,140,248,.7), rgba(167,139,250,.35) 45%, rgba(45,212,191,.6)) border-box;
        border: 1px solid transparent; font-size: 13px;
        box-shadow: 0 1px 2px rgba(15,18,30,.22), 0 16px 34px -12px rgba(15,18,30,.5);
        transform-origin: top center; animation: pop .22s cubic-bezier(.3,1.3,.5,1); }
      @keyframes pop { from { opacity: 0; transform: translateY(-4px) scale(.97); } }
      .p-head { padding: 11px 14px 8px; font-size: 11.5px; font-weight: 600; color: #a3a9c9; letter-spacing: .02em; }
      .p-head b { color: #fff; font-weight: 650; }
      .acct { width: 100%; display: flex; align-items: center; gap: 10px; padding: 9px 14px; border: 0; background: transparent;
        color: inherit; text-align: left; cursor: pointer; font-size: 13px; }
      .acct:hover, .acct:focus-visible { background: rgba(129,140,248,.16); outline: none; }
      .avatar { flex: none; width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; font-weight: 700; font-size: 12px;
        color: #fff; background: linear-gradient(135deg, #818cf8, #2dd4bf); }
      .who { flex: 1; min-width: 0; }
      .who b { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .who span { font-size: 11px; color: #a3a9c9; }
      .p-foot { display: block; width: 100%; padding: 9px 14px 11px; border: 0; border-top: 1px solid rgba(255,255,255,.08);
        background: transparent; color: #a5b4fc; font-size: 12px; font-weight: 600; text-align: left; cursor: pointer; }
      .p-foot:hover { color: #fff; }
      .p-lock { margin: 0 10px 6px; padding: 9px 10px; border-radius: 12px; display: grid; gap: 7px;
        background: rgba(129,140,248,.12); border: 1px solid rgba(129,140,248,.3); font-size: 12px; color: #c7d2fe; }
      .p-unlock { justify-self: start; padding: 6px 12px; border-radius: 9px; border: 0; cursor: pointer; font-size: 12px; font-weight: 650;
        color: #fff; background: linear-gradient(135deg, #818cf8, #a78bfa 50%, #2dd4bf); }
      .p-unlock:hover { filter: brightness(1.1); }
      .p-unlock:focus-visible { outline: 2px solid #818cf8; outline-offset: 2px; }
      .sweep { position: fixed; pointer-events: none; overflow: hidden; }
      .sweep::after { content: ""; position: absolute; inset: 0; transform: translateX(-100%);
        background: linear-gradient(90deg, transparent, rgba(129,140,248,.28), rgba(45,212,191,.3), transparent);
        animation: sweep var(--dur, 800ms) cubic-bezier(.45,.05,.35,1) forwards; }
      @keyframes sweep { to { transform: translateX(100%); } }
      .toast { position: fixed; padding: 5px 10px 5px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; color: #fff;
        display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; pointer-events: none;
        background: rgba(7,8,15,.92); box-shadow: 0 6px 16px -6px rgba(10,12,24,.5);
        animation: toast 2.2s ease forwards; }
      .toast i { width: 15px; height: 15px; border-radius: 50%; display: grid; place-items: center; font-style: normal; font-size: 10px;
        background: linear-gradient(135deg, #818cf8, #2dd4bf); }
      @keyframes toast { 0% { opacity: 0; transform: translateY(4px); } 12%, 80% { opacity: 1; transform: none; } 100% { opacity: 0; transform: translateY(-3px); } }
      @media (prefers-reduced-motion: reduce) { .sweep::after, .toast, .picker { animation-duration: .01s !important; } }
    </style>
    <button class="key" type="button" title="PrivSight: saved logins" aria-label="PrivSight saved logins">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3"/><path d="M16 7l3 3"/><path d="M14 9l2 2"/></svg>
    </button>
    <div class="picker" role="listbox" aria-label="Saved logins"></div>`;

  const keyBtn = shadow.querySelector('.key');
  const picker = shadow.querySelector('.picker');
  let keyAnchor = null;
  let pickerOpen = false;

  function place() {
    if (keyAnchor && keyAnchor.isConnected && keyAnchor.getClientRects().length) {
      const r = keyAnchor.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) {
        keyBtn.style.display = 'none';
      } else {
        keyBtn.style.display = 'grid';
        keyBtn.style.left = `${Math.round(r.right - 26 - Math.min(8, r.height / 4))}px`;
        keyBtn.style.top = `${Math.round(r.top + (r.height - 26) / 2)}px`;
      }
      if (pickerOpen) {
        picker.style.left = `${Math.round(Math.max(8, Math.min(r.left, innerWidth - 298)))}px`;
        picker.style.top = `${Math.round(Math.min(r.bottom + 6, innerHeight - picker.offsetHeight - 8))}px`;
      }
    } else {
      keyBtn.style.display = 'none';
      if (pickerOpen) closePicker();
    }
  }

  function showKey(field) {
    keyAnchor = field;
    place();
  }

  function hideKey() {
    keyAnchor = null;
    keyBtn.style.display = 'none';
  }

  function openPicker(login) {
    if (!accounts?.length || !login) return;
    const host = location.host;
    picker.replaceChildren();
    const head = document.createElement('div');
    head.className = 'p-head';
    head.append('Saved logins for ');
    const b = document.createElement('b');
    b.textContent = host;
    head.append(b);
    picker.append(head);
    if (vaultLocked) {
      const lock = document.createElement('div');
      lock.className = 'p-lock';
      const text = document.createElement('span');
      text.textContent = pendingFill ? 'Waiting for your passphrase in the PrivSight window…' : '🔒 Your password vault is locked.';
      const unlock = document.createElement('button');
      unlock.type = 'button';
      unlock.className = 'p-unlock';
      unlock.textContent = pendingFill ? 'Open the unlock window' : 'Unlock to fill';
      unlock.addEventListener('click', () => {
        if (!pendingFill) pendingFill = accounts.length === 1 ? accounts[0].id : null;
        requestUnlock();
      });
      lock.append(text, unlock);
      picker.append(lock);
    }
    for (const a of accounts) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'acct';
      row.setAttribute('role', 'option');
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.textContent = (a.username || '?').trim().charAt(0).toUpperCase() || '?';
      const who = document.createElement('span');
      who.className = 'who';
      const name = document.createElement('b');
      name.textContent = a.username || '(no username)';
      const meta = document.createElement('span');
      meta.textContent = a.autoSubmit ? 'Fills and signs in' : 'Fills the form';
      who.append(name, meta);
      row.append(avatar, who);
      row.addEventListener('click', () => {
        if (vaultLocked) { pendingFill = a.id; requestUnlock(); return; }
        fillWith(a.id, current || login, { allowSubmit: true });
      });
      picker.append(row);
    }
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'p-foot';
    manage.textContent = 'Manage saved logins';
    manage.addEventListener('click', () => { closePicker(); send({ type: 'ISLAND_OPEN', target: 'profile' }); });
    picker.append(manage);
    pickerOpen = true;
    picker.style.display = 'block';
    place();
  }

  function closePicker() {
    pickerOpen = false;
    picker.style.display = 'none';
  }

  /** Opens the vault's unlock window (a PrivSight extension page). */
  function requestUnlock() {
    send({ type: 'CRED_UNLOCK_REQUEST' });
    if (pickerOpen) openPicker(current || findLogin());   // "waiting for your passphrase"
  }

  // The background worker says the vault was just unlocked: fill now
  const onRuntimeMessage = (message, sender) => {
    if (!message || message.type !== 'VAULT_UNLOCKED' || sender?.id !== chrome.runtime.id || sender.tab) return;
    vaultLocked = false;
    accounts = null;
    const id = pendingFill;
    pendingFill = null;
    closePicker();
    const login = current || findLogin();
    if (!login) return;
    if (id) {
      loadAccounts().then(() => fillWith(id, login, { allowSubmit: true })).catch(() => {});
    } else {
      handled.delete(login.password || login.username);
      scheduleScan(100);
    }
  };
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  cleanups.push(() => chrome.runtime.onMessage.removeListener(onRuntimeMessage));

  keyBtn.addEventListener('mousedown', (e) => e.preventDefault());
  keyBtn.addEventListener('click', () => {
    if (pickerOpen) closePicker();
    else openPicker(current || findLogin());
  });

  // Fill effects: a light sweep across the field, a soft glow, then a small confirmation
  const fx = {
    start(el, ms) {
      const r = el.getBoundingClientRect();
      const sweep = document.createElement('div');
      sweep.className = 'sweep';
      Object.assign(sweep.style, {
        left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
        borderRadius: getComputedStyle(el).borderRadius,
      });
      sweep.style.setProperty('--dur', `${Math.max(500, ms + 200)}ms`);
      shadow.append(sweep);
      setTimeout(() => sweep.remove(), ms + 900);
      try {
        el.animate([
          { boxShadow: '0 0 0 0 rgba(129,140,248,0)' },
          { boxShadow: '0 0 0 3px rgba(129,140,248,.45), 0 0 16px rgba(45,212,191,.35)', offset: 0.25 },
          { boxShadow: '0 0 0 2px rgba(45,212,191,.35)', offset: 0.85 },
          { boxShadow: '0 0 0 0 rgba(45,212,191,0)' },
        ], { duration: ms + 700, easing: 'ease-out' });
      } catch (_) {}
    },
    done() {},
    toast(el, text) {
      if (!el || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const t = document.createElement('div');
      t.className = 'toast';
      const tick = document.createElement('i');
      tick.textContent = '✓';
      t.append(tick, text);
      t.style.left = `${Math.max(8, r.left)}px`;
      t.style.top = `${Math.max(8, r.top - 30)}px`;
      shadow.append(t);
      setTimeout(() => t.remove(), 2300);
    },
  };

  function onPointerDown(e) {
    if (pickerOpen && !e.composedPath().includes(host)) closePicker();
  }

  let frame = 0;
  const reposition = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  listen(window, 'scroll', reposition, true);
  listen(window, 'resize', reposition);
  listen(document, 'pointerdown', onPointerDown, true);
  // The user typing in the login form wins: stop any fill in progress (no
  // auto-submit after that) and get the picker out of the way.
  listen(document, 'input', (e) => {
    if (!e.isTrusted || !(e.target instanceof HTMLInputElement) || !current) return;
    if (e.target === current.username || e.target === current.password) {
      if (filling) userTyping = true;
      closePicker();
    }
  }, true);
  listen(document, 'keydown', (e) => { if (e.key === 'Escape' && pickerOpen) closePicker(); }, true);
  listen(window, 'popstate', () => scheduleScan(200));
  // A field the page re-renders gets a fresh chance; focusing an empty login field re-checks
  listen(document, 'focusin', (e) => {
    if (e.target instanceof HTMLInputElement && (e.target.type === 'password' || TEXT_TYPES.has(e.target.type))) scheduleScan(100);
  }, true);

  // Saved logins edited on the manage page apply without a reload
  const onStorage = (changes, area) => {
    if (area === 'local' && (changes.privsightCredentials || changes.privsightVault)) {
      accounts = null;
      scheduleScan(100);
    }
  };
  chrome.storage.onChanged.addListener(onStorage);
  cleanups.push(() => chrome.storage.onChanged.removeListener(onStorage));

  // Login-form detection, shared with content/credential-save.js (same detection, no second copy)
  globalThis.PrivSightLoginForms = Object.freeze({ findLogin, usable });

  function start() {
    (document.documentElement || document.body).appendChild(host);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'style', 'class', 'hidden', 'disabled'] });
    scheduleScan(250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  window.__PRIVSIGHT_CRED_CLEANUP__ = () => {
    observer.disconnect();
    clearTimeout(scanTimer);
    cleanups.forEach((fn) => { try { fn(); } catch (_) {} });
    host.remove();
    window.__PRIVSIGHT_CRED_CLEANUP__ = null;
  };
})();
