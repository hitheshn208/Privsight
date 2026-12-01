/**
 * PrivSight — Offer to save a login the user typed (content/credential-save.js)
 *
 * When the user signs in by hand (password typed or pasted by the user, not
 * autofilled, not typed by a page script or the agent) PrivSight notes the
 * login in the background worker's memory and, once the sign-in looks
 * successful, asks "Save this login?" (or "Update saved password?").
 *
 *   success = the page navigates away, or the password box goes away
 *   failure = the same login form is still there a few seconds later
 *             -> nothing is asked and the login is discarded
 *
 * Saving uses the existing saved-logins store (background/credentials.js),
 * so the login autofills on its site right away. One-time codes, PINs and
 * CAPTCHAs are never captured. Nothing is logged or sent off the device, and
 * the password never comes back to the page: the prompt only shows its length.
 */
(() => {
  'use strict';

  if (typeof window.__PRIVSIGHT_SAVE_CLEANUP__ === 'function') {
    try { window.__PRIVSIGHT_SAVE_CLEANUP__(); } catch (_) {}
  }
  const forms = globalThis.PrivSightLoginForms;
  if (window.top !== window || !chrome.runtime?.id || !forms || !/^https?:$/.test(location.protocol)) return;

  const HOST_ID = 'privsight-save-host';
  const NOT_A_PASSWORD = /\b(?:otp|one[\s-]?time|verification|verify|security code|captcha|cvv|cvc|pin|recovery|backup code|2fa|mfa|auth(?:entication)? code|passcode)\b/i;
  const SUBMIT_WORDS = /^(?:log ?in|sign ?in|login|signin|continue|next|submit|go|enter|sign up|register)\b/i;
  const OUTCOME_MS = 8000;
  const PROMPT_MS = 60000;

  const userTyped = new WeakSet();   // password fields the user typed or pasted into
  const DOC_ID = crypto.randomUUID(); // tells this page's sign-ins apart from the previous page's
  const cleanups = [];
  let lastCaptureAt = 0;
  let watching = null;

  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => resolve(chrome.runtime.lastError ? null : resp));
    } catch (_) {
      resolve(null);
    }
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  const describe = (el) => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.autocomplete,
    ...Array.from(el.labels || [], (l) => l.textContent)].join(' ');

  // ── What the user typed ─────────────────────────────────────
  // Only trusted (real user) input counts: autofill, page scripts and the
  // agent set values with untrusted events.
  listen(document, 'input', (e) => {
    if (e.isTrusted && e.target instanceof HTMLInputElement && e.target.type === 'password') userTyped.add(e.target);
  }, true);

  /** Username kept in a hidden field by some password steps ("Hi, you@example.com"). */
  function hiddenUsername(login) {
    const scope = login.form || login.scope;
    for (const el of scope?.querySelectorAll('input') || []) {
      if (el === login.password || !el.value) continue;
      if (/\b(?:username|email)\b/i.test(el.autocomplete) || /^(?:email|username|user|login|identifier)$/i.test(el.name || '')) {
        return el.value.trim();
      }
    }
    return '';
  }

  function readLogin() {
    const login = forms.findLogin();
    if (!login) return null;
    if (login.kind === 'username') {
      const username = login.username.value.trim();
      return username ? { kind: 'identifier', username } : null;
    }
    const pw = login.password;
    if (!pw.value || !userTyped.has(pw) || NOT_A_PASSWORD.test(describe(pw))) return null;
    return { kind: 'login', login, username: (login.username?.value || '').trim() || hiddenUsername(login), password: pw.value };
  }

  async function onSubmitIntent() {
    const read = readLogin();
    if (!read) return;
    if (read.kind === 'identifier') {
      send({ type: 'CRED_NOTE_IDENTIFIER', username: read.username });
      return;
    }
    if (Date.now() - lastCaptureAt < 800) return;   // submit + click + Enter for one sign-in
    lastCaptureAt = Date.now();
    const resp = await send({ type: 'CRED_CAPTURE', username: read.username, password: read.password, doc: DOC_ID });
    if (resp?.pendingId) watchOutcome(resp.pendingId, read.login.password);
  }

  // Submit by form, by button, or by Enter in the login form
  listen(document, 'submit', () => { onSubmitIntent(); }, true);
  listen(document, 'click', (e) => {
    if (!e.isTrusted) return;
    const control = e.target?.closest?.('button, input[type="submit"], input[type="image"], [role="button"]');
    if (!control) return;
    const label = (control.textContent || control.value || control.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (control.type === 'submit' || SUBMIT_WORDS.test(label)) onSubmitIntent();
  }, true);
  listen(document, 'keydown', (e) => {
    if (e.isTrusted && e.key === 'Enter' && e.target instanceof HTMLInputElement) onSubmitIntent();
  }, true);

  // ── Did the sign-in work? ───────────────────────────────────
  /** Same document (single-page apps): success once the password box is gone. */
  async function watchOutcome(id, passwordField) {
    watching = id;
    const until = Date.now() + OUTCOME_MS;
    while (Date.now() < until) {
      await sleep(400);
      if (watching !== id) return;             // a newer attempt took over
      const gone = !passwordField.isConnected || !forms.usable(passwordField);
      if (gone && !forms.findLogin()?.password) {
        watching = null;
        offer(id);
        return;
      }
    }
    // Still on the login form: probably a wrong password. Ask nothing, keep nothing.
    if (watching === id) {
      watching = null;
      send({ type: 'CRED_PENDING_RESOLVE', id, decision: 'failed' });
    }
  }

  /** New page after a sign-in: success unless the login form is back. */
  async function checkAfterNavigation() {
    await sleep(1200);
    // Only a sign-in made on an earlier page; one made here is watched by watchOutcome
    const resp = await send({ type: 'CRED_PENDING_GET', notFromDoc: DOC_ID });
    const p = resp?.pending;
    if (!p) return;
    if (forms.findLogin()?.password && p.sameOrigin) {
      send({ type: 'CRED_PENDING_RESOLVE', id: p.id, decision: 'failed' });
      return;
    }
    showPrompt(p);
  }

  async function offer(id) {
    const resp = await send({ type: 'CRED_PENDING_GET', id });
    if (resp?.pending) showPrompt(resp.pending);
  }

  // ── The prompt ──────────────────────────────────────────────
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;z-index:2147483647!important;overflow:visible!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const ROBOT = chrome.runtime.getURL('icons/robot.png');
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      .card { position: fixed; top: 16px; right: 16px; width: 330px; max-width: calc(100vw - 32px); display: none;
        border-radius: 20px; padding: 16px; color: #f4f5fb; font-size: 13px; line-height: 1.45;
        background: linear-gradient(180deg, rgba(96,165,250,.08), rgba(3,4,8,0) 45%) padding-box, linear-gradient(rgba(3,4,8,.97), rgba(3,4,8,.97)) padding-box,
          linear-gradient(160deg, rgba(191,219,254,.55), rgba(96,165,250,.25) 45%, rgba(59,130,246,.6)) border-box;
        border: 1px solid transparent;
        box-shadow: inset 0 1px 0 rgba(191,219,254,.1), 0 1px 2px rgba(0,0,0,.3), 0 8px 16px -6px rgba(0,0,0,.4), 0 26px 44px -14px rgba(0,0,0,.6), 0 22px 40px -24px rgba(37,99,235,.55);
        animation: in .35s cubic-bezier(.3,1.25,.5,1); }
      @keyframes in { from { opacity: 0; transform: translateY(-10px) scale(.97); } }
      .card.out { animation: out .22s ease forwards; }
      @keyframes out { to { opacity: 0; transform: translateY(-8px) scale(.97); } }
      .head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
      .head img { width: 34px; height: 34px; border-radius: 50%; box-shadow: 0 6px 12px -6px rgba(0,0,0,.6); }
      .title { font-weight: 700; font-size: 14px; color: #fff; }
      .site { font-size: 11.5px; color: rgba(191,219,254,.62); }
      .site b { color: #dbeafe; font-weight: 600; }
      .rows { display: grid; gap: 6px; padding: 10px 12px; border-radius: 14px; background: linear-gradient(180deg, rgba(96,165,250,.09), rgba(37,99,235,.03) 60%, rgba(255,255,255,.015)); border: 1px solid rgba(147,197,253,.14); }
      .row { display: flex; gap: 10px; align-items: baseline; }
      .row span { flex: none; width: 68px; font-size: 11px; color: rgba(191,219,254,.62); }
      .row b { min-width: 0; font-weight: 600; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .row .dots { letter-spacing: .14em; color: #bfdbfe; }
      .note { display: flex; gap: 6px; align-items: center; margin: 10px 2px 12px; font-size: 11.5px; color: rgba(191,219,254,.62); }
      .note svg { flex: none; color: #7dd3fc; }
      .actions { display: flex; gap: 8px; }
      button { flex: 1; height: 36px; border-radius: 12px; font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif; cursor: pointer;
        border: 1px solid rgba(147,197,253,.16); background: rgba(96,165,250,.06); color: #f4f5fb; transition: filter .15s, transform .1s; }
      button:hover { filter: brightness(1.15); }
      button:active { transform: scale(.98); }
      button:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
      .save { border: 0; color: #fff; background: linear-gradient(135deg, #8bbdf6, #3b7fe6 50%, #36aee0); box-shadow: inset 0 1px 0 rgba(255,255,255,.25), 0 6px 16px -8px rgba(37,99,235,.7); }
      @media (prefers-reduced-motion: reduce) { .card, .card.out { animation-duration: .01s !important; } }
    </style>
    <div class="card" role="dialog" aria-modal="false" aria-labelledby="ps-save-title">
      <div class="head">
        <img src="${ROBOT}" alt="">
        <div><div class="title" id="ps-save-title"></div><div class="site"></div></div>
      </div>
      <div class="rows">
        <div class="row"><span>Username</span><b class="user"></b></div>
        <div class="row"><span>Password</span><b class="dots"></b></div>
      </div>
      <div class="note"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z"/></svg>Stored only in this browser. Never sent to PrivSight's AI.</div>
      <div class="actions">
        <button type="button" class="save"></button>
        <button type="button" class="later">Not now</button>
      </div>
    </div>`;

  const ui = {
    card: shadow.querySelector('.card'),
    title: shadow.querySelector('.title'),
    site: shadow.querySelector('.site'),
    user: shadow.querySelector('.user'),
    dots: shadow.querySelector('.dots'),
    save: shadow.querySelector('.save'),
    later: shadow.querySelector('.later'),
  };
  let current = null;
  let expireTimer = 0;

  function showPrompt(p) {
    current = p;
    const update = p.mode === 'update';
    ui.title.textContent = update ? 'Update saved password?' : 'Save this login?';
    ui.site.replaceChildren(update ? 'New password for ' : 'For ', Object.assign(document.createElement('b'), { textContent: p.host }));
    ui.user.textContent = p.username || '(no username)';
    ui.dots.textContent = '•'.repeat(Math.min(14, Math.max(6, p.passwordLength || 8)));
    ui.save.textContent = update ? 'Update' : 'Save';
    ui.card.classList.remove('out');
    ui.card.style.display = 'block';
    if (!host.isConnected) (document.documentElement || document.body).appendChild(host);
    clearTimeout(expireTimer);
    expireTimer = setTimeout(() => answer('expired'), PROMPT_MS);
    ui.save.focus({ preventScroll: true });
  }

  async function answer(decision) {
    const p = current;
    if (!p) return;
    current = null;
    clearTimeout(expireTimer);
    ui.card.classList.add('out');
    setTimeout(() => { if (!current) ui.card.style.display = 'none'; }, 230);
    await send({ type: 'CRED_PENDING_RESOLVE', id: p.id, decision });
  }

  ui.save.addEventListener('click', () => answer('save'));
  ui.later.addEventListener('click', () => answer('not_now'));
  listen(document, 'keydown', (e) => { if (e.key === 'Escape' && current) answer('not_now'); }, true);
  // Keys in the prompt must not reach the page's shortcuts
  ['keydown', 'keyup', 'keypress'].forEach((t) => ui.card.addEventListener(t, (e) => { if (e.key !== 'Escape') e.stopPropagation(); }));

  function start() {
    (document.documentElement || document.body).appendChild(host);
    checkAfterNavigation();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();

  window.__PRIVSIGHT_SAVE_CLEANUP__ = () => {
    cleanups.forEach((fn) => { try { fn(); } catch (_) {} });
    clearTimeout(expireTimer);
    host.remove();
    window.__PRIVSIGHT_SAVE_CLEANUP__ = null;
  };
})();
