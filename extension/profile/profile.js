/*
 * Saved logins manager.
 *
 * Saved logins live in an encrypted vault (background/vault.js): this page
 * never reads the credential store itself. It asks the background worker
 * (VAULT_* messages, accepted from PrivSight's own pages only) to list logins
 * without passwords, reveal one password on request, and save / delete.
 * Adding, editing, revealing and deleting need the vault unlocked.
 * Each login has its own Autofill and Auto-submit settings. Nothing here is logged.
 *
 * profile.html?site=https://example.com opens the editor for that site.
 */
(() => {
  'use strict';

  const KEYS = globalThis.PrivSightConfig.storageKeys;
  const { mount: mountVaultForm, send } = globalThis.PrivSightVaultForm;
  const NOTICE_KEY = 'privsightLegacyProfileRemoved';
  const VAULT_KEY = 'privsightVault';
  const SESSION_KEY = 'privsightVaultSession';
  const $ = (id) => document.getElementById(id);

  let creds = [];             // [{ id, origin, username, autofill, autoSubmit, legacy }] (no passwords)
  let vault = { exists: false, unlocked: false, legacy: 0, idleMinutes: 15 };
  let editingId = null;       // null = adding
  let query = '';
  const revealed = new Map(); // id -> password, only while shown and unlocked
  let vaultMode = null;       // which form is mounted in the vault card

  const canEdit = () => vault.exists && vault.unlocked;

  // ── Storage (non-secret settings only) ──────────────────────
  const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, resolve));
  const storageSet = (items) => new Promise((resolve) => chrome.storage.local.set(items, resolve));

  async function load() {
    const [status, list] = await Promise.all([send({ type: 'VAULT_STATUS' }), send({ type: 'VAULT_LIST' })]);
    if (status.ok) vault = status;
    creds = list.ok && Array.isArray(list.logins) ? list.logins : [];
    if (!canEdit()) revealed.clear();
  }

  async function refresh() {
    await load();
    renderVault();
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

  function showStatus(text) {
    $('pf-status').textContent = text;
    clearTimeout(showStatus.timer);
    showStatus.timer = setTimeout(() => { $('pf-status').textContent = ''; }, 2600);
  }

  const LOCKED_HINT = 'Unlock the vault first';

  function vaultError(resp) {
    switch (resp && resp.error) {
      case 'locked': return 'The vault is locked. Unlock it first.';
      case 'no_vault': return 'Create the vault first.';
      case 'duplicate': return 'That login is already saved. Edit that one instead.';
      case 'bad_origin': return 'Enter a website address, like https://example.com.';
      case 'no_password': return 'Enter the password for this login.';
      case 'too_long': return 'That password is too long.';
      case 'damaged': return 'This saved password could not be decrypted.';
      default: return 'Something went wrong. Please try again.';
    }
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

  function toggle(checked, label, onChange, disabled) {
    const input = el('input', { type: 'checkbox', checked, disabled, 'aria-label': label, onchange: (e) => onChange(e.target.checked) });
    return el('label', { className: 'pf-toggle pf-toggle--sm', title: disabled ? LOCKED_HINT : label }, input, el('span', { className: 'pf-toggle__slider' }));
  }

  // ── Vault card ──────────────────────────────────────────────
  function renderVault() {
    const badge = $('pf-vault-badge');
    const text = $('pf-vault-text');
    const body = $('pf-vault-body');
    $('pf-vault-lock').hidden = !canEdit();
    $('pf-vault-change').hidden = !canEdit();
    $('pf-vault-reset').hidden = !vault.exists;

    let mode = null;
    if (!vault.exists) {
      badge.className = 'pf-vault-badge is-none';
      badge.textContent = 'Not set up';
      text.textContent = vault.legacy
        ? `${vault.legacy} saved login${vault.legacy === 1 ? ' is' : 's are'} stored without encryption. Create the vault to encrypt them.`
        : 'Create a vault to start saving logins. Passwords are encrypted with your passphrase.';
      mode = 'setup';
    } else if (!vault.unlocked) {
      badge.className = 'pf-vault-badge is-locked';
      badge.textContent = '🔒 Locked';
      text.textContent = 'Unlock to see, add or change saved logins. Autofill asks for the passphrase when it needs it.';
      mode = 'unlock';
    } else {
      badge.className = 'pf-vault-badge is-open';
      badge.textContent = '🔓 Unlocked';
      text.textContent = `Encrypted with AES-256. Locks after ${vault.idleMinutes || 15} minutes without use, and when Chrome closes.`;
      mode = vaultMode === 'change' ? 'change' : null;
    }

    if (mode === vaultMode && (mode === null || body.childElementCount)) return;   // keep what the user is typing
    vaultMode = mode;
    if (!mode) { body.replaceChildren(); return; }
    mountVaultForm(body, {
      mode, legacy: vault.legacy,
      onDone: (what, resp) => {
        if (what === 'created') showStatus(resp?.encrypted ? `Vault created: ${resp.encrypted} login${resp.encrypted === 1 ? '' : 's'} encrypted` : 'Vault created');
        if (what === 'unlocked') showStatus('Vault unlocked');
        if (what === 'reset') showStatus('Vault reset: saved logins deleted');
        vaultMode = null;
        refresh();
      },
    });
  }

  // ── List ────────────────────────────────────────────────────
  function render() {
    const q = query.trim().toLowerCase();
    const sorted = [...creds].sort((a, b) => hostOf(a.origin).localeCompare(hostOf(b.origin)) || String(a.username).localeCompare(String(b.username)));
    const rows = q ? sorted.filter((c) => `${c.origin} ${c.username}`.toLowerCase().includes(q)) : sorted;
    const sites = new Set(creds.map((c) => c.origin)).size;
    const editable = canEdit();

    $('pf-count').textContent = creds.length
      ? `${creds.length} login${creds.length === 1 ? '' : 's'} on ${sites} website${sites === 1 ? '' : 's'}`
      : 'No saved logins yet.';
    $('pf-search').hidden = creds.length < 4;
    $('pf-empty').hidden = creds.length > 0;
    $('pf-add').disabled = !editable;
    $('pf-add').title = editable ? '' : (vault.exists ? LOCKED_HINT : 'Create the vault first');
    $('pf-list').classList.toggle('is-locked-list', !editable);
    if (!editable && !$('pf-editor').hidden) closeEditor();

    $('pf-list').replaceChildren(...rows.map((c) => {
      const shown = editable && revealed.has(c.id);
      const pw = el('span', { className: `pf-pw${shown ? '' : ' is-masked'}` }, shown ? revealed.get(c.id) : '•'.repeat(10));
      const eye = el('button', {
        type: 'button', className: 'pf-eye', html: shown ? EYE_OFF : EYE, disabled: !editable,
        title: !editable ? LOCKED_HINT : shown ? 'Hide password' : 'Show password',
        'aria-label': shown ? 'Hide password' : 'Show password',
        onclick: () => reveal(c, !shown),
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
            toggle(c.autofill !== false, `Autofill for ${hostOf(c.origin)}`, (on) => update(c.id, { autofill: on }, on ? 'Autofill on' : 'Autofill off'), !editable)),
          el('div', { className: 'pf-flag' }, el('span', {}, 'Auto-submit'),
            toggle(Boolean(c.autoSubmit), `Auto-submit for ${hostOf(c.origin)}`, (on) => update(c.id, { autoSubmit: on }, on ? 'Auto-submit on' : 'Auto-submit off'), !editable))),
        el('div', { className: 'pf-row-actions' },
          el('button', { type: 'button', className: 'pf-btn pf-btn--ghost pf-btn--sm', disabled: !editable, title: editable ? '' : LOCKED_HINT, onclick: () => openEditor(c) }, 'Edit'),
          el('button', { type: 'button', className: 'pf-btn pf-btn--danger pf-btn--sm', disabled: !editable, title: editable ? '' : LOCKED_HINT, onclick: () => remove(c) }, 'Delete')));
    }));
  }

  async function reveal(c, show) {
    if (!show) {
      revealed.delete(c.id);
      render();
      return;
    }
    const resp = await send({ type: 'VAULT_REVEAL', id: c.id });
    if (!resp.ok) { showStatus(vaultError(resp)); return; }
    revealed.set(c.id, resp.password);
    render();
    // Hide again after a while
    setTimeout(() => { if (revealed.delete(c.id)) render(); }, 30000);
  }

  async function update(id, patch, message) {
    const resp = await send({ type: 'VAULT_SAVE', login: { id, ...patch } });
    showStatus(resp.ok ? message : vaultError(resp));
    await refresh();
  }

  async function remove(c) {
    if (!confirm(`Delete the saved login${c.username ? ` "${c.username}"` : ''} for ${hostOf(c.origin)}?`)) return;
    const resp = await send({ type: 'VAULT_DELETE', id: c.id });
    revealed.delete(c.id);
    showStatus(resp.ok ? 'Login deleted' : vaultError(resp));
    await refresh();
  }

  // ── Add / edit ──────────────────────────────────────────────
  function setPasswordVisible(on) {
    $('pf-password').type = on ? 'text' : 'password';
    $('pf-password-eye').innerHTML = on ? EYE_OFF : EYE;
    $('pf-password-eye').title = on ? 'Hide password' : 'Show password';
    $('pf-password-eye').setAttribute('aria-label', $('pf-password-eye').title);
  }

  function openEditor(c = null, site = '') {
    if (!canEdit()) {
      showStatus(vault.exists ? 'Unlock the vault to add or edit logins' : 'Create the vault to save logins');
      $('pf-vault').scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    editingId = c ? c.id : null;
    $('pf-editor-title').textContent = c ? `Edit login for ${hostOf(c.origin)}` : 'Add a login';
    $('pf-site').value = c ? c.origin : site;
    $('pf-username').value = c ? c.username || '' : '';
    // Editing never pre-fills the password: leave it empty to keep the saved one
    $('pf-password').value = '';
    $('pf-password').required = !c;
    $('pf-password').placeholder = c ? 'Unchanged (type to replace)' : '';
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
      : !password && !editingId ? 'Enter the password for this login.'
        : creds.some((c) => c.id !== editingId && c.origin === origin && String(c.username || '').toLowerCase() === username.toLowerCase())
          ? `A login for ${username || 'this account'} on ${hostOf(origin)} is already saved. Edit that one instead.`
          : '';
    if (error) {
      $('pf-error').textContent = error;
      return;
    }
    const login = { origin, username, autofill: $('pf-autofill').checked, autoSubmit: $('pf-autosubmit').checked };
    if (editingId) login.id = editingId;
    if (password) login.password = password;
    const resp = await send({ type: 'VAULT_SAVE', login });
    if (!resp.ok) {
      $('pf-error').textContent = vaultError(resp);
      return;
    }
    const wasEditing = Boolean(editingId);
    if (wasEditing) revealed.delete(editingId);
    closeEditor();
    showStatus(wasEditing ? 'Login updated' : `Login saved for ${hostOf(origin)}`);
    await refresh();
  }

  // ── Init ────────────────────────────────────────────────────
  async function init() {
    await refresh();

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

    $('pf-vault-lock').addEventListener('click', async () => {
      await send({ type: 'VAULT_LOCK' });
      revealed.clear();
      showStatus('Vault locked');
      refresh();
    });
    $('pf-vault-change').addEventListener('click', () => {
      vaultMode = null;
      mountVaultForm($('pf-vault-body'), {
        mode: 'change',
        onDone: (what) => {
          vaultMode = null;
          if (what === 'changed') showStatus('Passphrase changed: every password was re-encrypted');
          refresh();
        },
      });
      vaultMode = 'change';
    });
    $('pf-vault-reset').addEventListener('click', async () => {
      const sure = confirm('Reset deletes the vault and every saved login. This cannot be undone. Continue?');
      if (!sure) return;
      await send({ type: 'VAULT_RESET' });
      revealed.clear();
      vaultMode = null;
      showStatus('Vault reset: saved logins deleted');
      refresh();
    });

    // Changed in another tab, unlocked from the unlock window, or locked when idle
    let pending = 0;
    chrome.storage.onChanged.addListener((changes, area) => {
      const relevant = (area === 'local' && (changes[KEYS.credentials] || changes[VAULT_KEY]))
        || (area === 'session' && changes[SESSION_KEY]);
      if (!relevant) return;
      clearTimeout(pending);
      pending = setTimeout(refresh, 80);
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
      } else if (canEdit()) {
        openEditor(null, site);
      }
    }
  }

  init();
})();
