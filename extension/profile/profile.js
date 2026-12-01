/*
 * Saved logins manager. Reads / writes chrome.storage.local only:
 *   privsightCredentials: [{ id, origin, username, password, autofill, autoSubmit, createdAt, updatedAt }]
 * Each login has its own Autofill and Auto-submit settings; there are no
 * global ones. Pages get a login only through the background worker, and only
 * on its exact origin (background/credentials.js). Nothing here is logged.
 *
 * profile.html?site=https://example.com opens the editor for that site.
 */
(() => {
  'use strict';

  const KEYS = globalThis.PrivSightConfig.storageKeys;
  const NOTICE_KEY = 'privsightLegacyProfileRemoved';
  const $ = (id) => document.getElementById(id);

  let creds = [];
  let editingId = null;      // null = adding
  let query = '';
  const revealed = new Set();

  // ── Storage ─────────────────────────────────────────────────
  const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, resolve));
  const storageSet = (items) => new Promise((resolve) => chrome.storage.local.set(items, resolve));

  async function load() {
    const items = await storageGet(KEYS.credentials);
    creds = Array.isArray(items[KEYS.credentials]) ? items[KEYS.credentials] : [];
  }

  async function save(next) {
    creds = next;
    await storageSet({ [KEYS.credentials]: creds });
    render();
  }

  // ── Helpers ─────────────────────────────────────────────────
  /** "github.com" / "https://github.com/login" -> "https://github.com"; null if not a web address. */
  function toOrigin(input) {
    let value = String(input || '').trim();
    if (!value) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && url.hostname ? url.origin : null;
    } catch (_) {
      return null;
    }
  }

  const hostOf = (origin) => { try { return new URL(origin).host.replace(/^www\./, ''); } catch (_) { return origin; } };
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `c_${Date.now()}_${Math.random().toString(36).slice(2)}`);

  function showStatus(text) {
    $('pf-status').textContent = text;
    clearTimeout(showStatus.timer);
    showStatus.timer = setTimeout(() => { $('pf-status').textContent = ''; }, 2600);
  }

  const EYE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.9 9.9 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === 'className') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node && !k.includes('-')) node[k] = v;
      else node.setAttribute(k, v);
    });
    children.forEach((c) => { if (c != null) node.append(c); });
    return node;
  }

  function toggle(checked, label, onChange) {
    const input = el('input', { type: 'checkbox', checked, 'aria-label': label, onchange: (e) => onChange(e.target.checked) });
    return el('label', { className: 'pf-toggle pf-toggle--sm', title: label }, input, el('span', { className: 'pf-toggle__slider' }));
  }

  // ── List ────────────────────────────────────────────────────
  function render() {
    const q = query.trim().toLowerCase();
    const sorted = [...creds].sort((a, b) => hostOf(a.origin).localeCompare(hostOf(b.origin)) || String(a.username).localeCompare(String(b.username)));
    const rows = q ? sorted.filter((c) => `${c.origin} ${c.username}`.toLowerCase().includes(q)) : sorted;
    const sites = new Set(creds.map((c) => c.origin)).size;

    $('pf-count').textContent = creds.length
      ? `${creds.length} login${creds.length === 1 ? '' : 's'} on ${sites} website${sites === 1 ? '' : 's'}`
      : 'No saved logins yet.';
    $('pf-search').hidden = creds.length < 4;
    $('pf-empty').hidden = creds.length > 0;

    $('pf-list').replaceChildren(...rows.map((c) => {
      const shown = revealed.has(c.id);
      const pw = el('span', { className: `pf-pw${shown ? '' : ' is-masked'}` }, shown ? c.password : '•'.repeat(Math.min(12, Math.max(8, String(c.password || '').length))));
      const eye = el('button', {
        type: 'button', className: 'pf-eye', html: shown ? EYE_OFF : EYE,
        title: shown ? 'Hide password' : 'Show password', 'aria-label': shown ? 'Hide password' : 'Show password',
        onclick: () => { if (shown) revealed.delete(c.id); else revealed.add(c.id); render(); },
      });

      return el('li', { className: 'pf-item', 'data-origin': c.origin },
        el('span', { className: 'pf-mono', 'aria-hidden': 'true' }, hostOf(c.origin).charAt(0).toUpperCase()),
        el('div', { className: 'pf-who' },
          el('b', { title: c.origin }, hostOf(c.origin)),
          el('span', { className: 'pf-origin' }, c.origin),
          el('span', { className: 'pf-user' }, c.username || '(no username)'),
          el('span', { className: 'pf-pwrow' }, pw, eye)),
        el('div', { className: 'pf-flags' },
          el('div', { className: 'pf-flag' }, el('span', {}, 'Autofill'),
            toggle(c.autofill !== false, `Autofill for ${hostOf(c.origin)}`, (on) => update(c.id, { autofill: on }, on ? 'Autofill on' : 'Autofill off'))),
          el('div', { className: 'pf-flag' }, el('span', {}, 'Auto-submit'),
            toggle(Boolean(c.autoSubmit), `Auto-submit for ${hostOf(c.origin)}`, (on) => update(c.id, { autoSubmit: on }, on ? 'Auto-submit on' : 'Auto-submit off')))),
        el('div', { className: 'pf-row-actions' },
          el('button', { type: 'button', className: 'pf-btn pf-btn--ghost pf-btn--sm', onclick: () => openEditor(c) }, 'Edit'),
          el('button', { type: 'button', className: 'pf-btn pf-btn--danger pf-btn--sm', onclick: () => remove(c) }, 'Delete')));
    }));
  }

  async function update(id, patch, message) {
    await save(creds.map((c) => (c.id === id ? { ...c, ...patch, updatedAt: Date.now() } : c)));
    if (message) showStatus(message);
  }

  async function remove(c) {
    if (!confirm(`Delete the saved login${c.username ? ` "${c.username}"` : ''} for ${hostOf(c.origin)}?`)) return;
    revealed.delete(c.id);
    await save(creds.filter((x) => x.id !== c.id));
    showStatus('Login deleted');
  }

  // ── Add / edit ──────────────────────────────────────────────
  function setPasswordVisible(on) {
    $('pf-password').type = on ? 'text' : 'password';
    $('pf-password-eye').innerHTML = on ? EYE_OFF : EYE;
    $('pf-password-eye').title = on ? 'Hide password' : 'Show password';
    $('pf-password-eye').setAttribute('aria-label', $('pf-password-eye').title);
  }

  function openEditor(c = null, site = '') {
    editingId = c ? c.id : null;
    $('pf-editor-title').textContent = c ? `Edit login for ${hostOf(c.origin)}` : 'Add a login';
    $('pf-site').value = c ? c.origin : site;
    $('pf-username').value = c ? c.username || '' : '';
    $('pf-password').value = c ? c.password || '' : '';
    $('pf-autofill').checked = c ? c.autofill !== false : true;
    $('pf-autosubmit').checked = c ? Boolean(c.autoSubmit) : false;
    $('pf-error').textContent = '';
    setPasswordVisible(false);
    $('pf-editor').hidden = false;
    $('pf-add').hidden = true;
    ($('pf-site').value ? $('pf-username') : $('pf-site')).focus();
    $('pf-editor').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function closeEditor() {
    editingId = null;
    $('pf-editor').hidden = true;
    $('pf-add').hidden = false;
    $('pf-password').value = '';
    setPasswordVisible(false);
  }

  async function submitEditor(e) {
    e.preventDefault();
    const origin = toOrigin($('pf-site').value);
    const username = $('pf-username').value.trim();
    const password = $('pf-password').value;
    const error = !origin ? 'Enter a website address, like https://example.com.'
      : !password ? 'Enter the password for this login.'
        : creds.some((c) => c.id !== editingId && c.origin === origin && String(c.username || '').toLowerCase() === username.toLowerCase())
          ? `A login for ${username || 'this account'} on ${hostOf(origin)} is already saved. Edit that one instead.`
          : '';
    if (error) {
      $('pf-error').textContent = error;
      return;
    }
    const fields = { origin, username, password, autofill: $('pf-autofill').checked, autoSubmit: $('pf-autosubmit').checked, updatedAt: Date.now() };
    const next = editingId
      ? creds.map((c) => (c.id === editingId ? { ...c, ...fields } : c))
      : [...creds, { id: newId(), createdAt: Date.now(), ...fields }];
    const wasEditing = Boolean(editingId);
    closeEditor();
    await save(next);
    showStatus(wasEditing ? 'Login updated' : `Login saved for ${hostOf(origin)}`);
  }

  // ── Init ────────────────────────────────────────────────────
  async function init() {
    await load();
    render();

    const items = await storageGet([KEYS.guard, NOTICE_KEY]);
    $('pf-guard').checked = items[KEYS.guard]?.enabled !== false;
    $('pf-guard').addEventListener('change', async (event) => {
      await storageSet({ [KEYS.guard]: { enabled: event.target.checked } });
      showStatus(event.target.checked ? 'Personal data warnings on' : 'Personal data warnings off');
    });

    if (items[NOTICE_KEY]) $('pf-notice').hidden = false;
    $('pf-notice-close').addEventListener('click', () => {
      $('pf-notice').hidden = true;
      chrome.storage.local.remove(NOTICE_KEY);
    });

    $('pf-add').addEventListener('click', () => openEditor());
    $('pf-cancel').addEventListener('click', closeEditor);
    $('pf-editor').addEventListener('submit', submitEditor);
    $('pf-password-eye').innerHTML = EYE;
    $('pf-password-eye').addEventListener('click', () => setPasswordVisible($('pf-password').type === 'password'));
    $('pf-search').addEventListener('input', (e) => { query = e.target.value; render(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('pf-editor').hidden) closeEditor(); });

    // Edited in another tab
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[KEYS.credentials]) {
        creds = Array.isArray(changes[KEYS.credentials].newValue) ? changes[KEYS.credentials].newValue : [];
        render();
      }
    });

    // Opened from a page (?site=https://example.com): start adding a login for it
    const site = toOrigin(new URLSearchParams(location.search).get('site'));
    // Every saved login stays listed; this site's entries are just brought into view.
    if (site) {
      const mine = Array.from($('pf-list').querySelectorAll('.pf-item')).filter((li) => li.dataset.origin === site);
      if (mine.length) {
        mine.forEach((li) => li.classList.add('is-current'));
        mine[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
        setTimeout(() => mine.forEach((li) => li.classList.remove('is-current')), 2400);
      } else {
        openEditor(null, site);
      }
    }
  }

  init();
})();
