/**
 * PrivSight — Saved logins (background/credentials.js)
 *
 * The only place that reads the credential store. Pages get credentials
 * through these messages, and only for their own exact origin
 * (scheme + host + port), taken from the browser-supplied sender — never from
 * anything the page says. Nothing here is logged or sent to any server.
 *
 * Messages (from PrivSight content scripts, top frame only):
 *   CRED_LIST            -> { ok, accounts: [{ id, username, autofill, autoSubmit }] }   (no passwords)
 *   CRED_GET { id }      -> { ok, username, password }                                   (same origin only)
 *   CRED_MASK_VALUES     -> { ok, values: [...] }   this origin's usernames/passwords, to mask them on its pages
 *   CRED_SCAN_TEXT { text } -> { ok, findings: [{ text, kind, site }] }  saved values already present in `text`
 *   CRED_AUTO_SUBMITTED  -> tells the agent runner a saved login was just submitted on this tab
 *
 * Record: { id, origin, username, password, autofill, autoSubmit, createdAt, updatedAt }
 */
(function (global) {
  'use strict';

  const KEY = 'privsightCredentials';

  // ── One-time migration: the old global autofill profile is removed ──
  // Version 1 kept name / contact / address / government ID / bank details in
  // 'privsightProfile' and 'privsightAutofillSettings'. That feature is gone,
  // so its data is deleted from this browser (nothing in it can become a
  // website login), and the saved-logins page tells the user once.
  const LEGACY_KEYS = ['privsightProfile', 'privsightAutofillSettings'];
  const MIGRATION_KEY = 'privsightMigration';
  const MIGRATION_VERSION = 2;
  const NOTICE_KEY = 'privsightLegacyProfileRemoved';

  async function migrateLegacyProfile() {
    try {
      const items = await chrome.storage.local.get([...LEGACY_KEYS, MIGRATION_KEY]);
      if ((items[MIGRATION_KEY] || 0) >= MIGRATION_VERSION) return;
      const hadProfile = LEGACY_KEYS.some((key) => items[key] !== undefined);
      await chrome.storage.local.remove(LEGACY_KEYS);
      await chrome.storage.local.set({ [MIGRATION_KEY]: MIGRATION_VERSION, ...(hadProfile ? { [NOTICE_KEY]: true } : {}) });
    } catch (err) {
      console.warn('[PrivSight] Could not remove the old autofill profile:', err?.message || err);
    }
  }
  const migrated = migrateLegacyProfile();

  // ── Store ───────────────────────────────────────────────────
  function normalizeOrigin(value) {
    try {
      const url = new URL(String(value || '').trim());
      return /^https?:$/.test(url.protocol) ? url.origin : null;
    } catch (_) {
      return null;
    }
  }

  async function loadAll() {
    await migrated;
    const items = await chrome.storage.local.get(KEY);
    const list = Array.isArray(items[KEY]) ? items[KEY] : [];
    return list.filter((c) => c && typeof c === 'object' && normalizeOrigin(c.origin) === c.origin);
  }

  async function forOrigin(origin) {
    return (await loadAll()).filter((c) => c.origin === origin);
  }

  /** The page origin of a message, from the browser — only PrivSight's own top-frame content scripts. */
  function senderOrigin(sender) {
    if (!sender || sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return null;
    return normalizeOrigin(sender.origin && sender.origin !== 'null' ? sender.origin : sender.url);
  }

  const hostOf = (origin) => {
    try { return new URL(origin).host; } catch (_) { return origin; }
  };

  /** Saved values (all sites) that appear in `text`; returns only substrings of `text` itself. */
  function scanText(text, list) {
    const findings = [];
    const lower = text.toLowerCase();
    for (const c of list) {
      const site = hostOf(c.origin);
      const password = String(c.password || '');
      if (password.length >= 4 && text.includes(password)) {
        findings.push({ text: password, kind: 'password', site });
      }
      const username = String(c.username || '').trim();
      if (username.length >= 3) {
        const at = lower.indexOf(username.toLowerCase());
        if (at >= 0) findings.push({ text: text.slice(at, at + username.length), kind: 'username', site });
      }
    }
    return findings;
  }

  // ── Offering to save a login the user typed (content/credential-save.js) ──
  // A submitted login waits here, in memory only, until the user answers the
  // save prompt. It is never written to storage without "Save", never handed
  // back to a page (the prompt only gets the username and password length),
  // and is dropped on "Not now", a failed sign-in, tab close, or after 2 minutes.
  const PENDING_TTL_MS = 2 * 60 * 1000;
  const IDENTIFIER_TTL_MS = 10 * 60 * 1000;
  const pending = new Map();      // tabId -> { id, origin, username, password, mode, existingId, at, shown }
  const identifiers = new Map();  // tabId -> { origin, username, at }  (email step of two-step logins)
  const declined = new Set();     // "origin\nusername" answered "Not now" this browser session

  const sameUser = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  function livePending(tabId) {
    const p = pending.get(tabId);
    if (p && Date.now() - p.at > PENDING_TTL_MS) pending.delete(tabId);
    return pending.get(tabId) || null;
  }

  chrome.tabs.onRemoved.addListener((tabId) => {
    pending.delete(tabId);
    identifiers.delete(tabId);
  });

  /** Queues a typed login for the save prompt; null when there is nothing to ask. */
  async function capture(tabId, origin, username, password, doc) {
    username = String(username || '').trim();
    password = String(password || '');
    if (!password || password.length > 512 || username.length > 256) return null;
    if (!username) {
      const id = identifiers.get(tabId);
      if (id && id.origin === origin && Date.now() - id.at < IDENTIFIER_TTL_MS) username = id.username;
    }
    if (declined.has(`${origin}\n${username.toLowerCase()}`)) return null;

    const saved = await forOrigin(origin);
    const same = saved.filter((c) => sameUser(c.username, username));
    if (same.some((c) => c.password === password)) return null;   // already saved as-is
    const mode = same.length ? 'update' : 'save';
    const p = { id: crypto.randomUUID(), origin, username, password, mode, existingId: same[0]?.id || null,
      doc: String(doc || ''), at: Date.now(), shown: false };
    pending.set(tabId, p);
    setTimeout(() => { if (pending.get(tabId) === p) pending.delete(tabId); }, PENDING_TTL_MS + 1000);
    return p;
  }

  async function savePending(p) {
    const items = await chrome.storage.local.get(KEY);
    const list = Array.isArray(items[KEY]) ? items[KEY] : [];
    const now = Date.now();
    const existing = list.find((c) => c.origin === p.origin && sameUser(c.username, p.username));
    const next = existing
      ? list.map((c) => (c === existing ? { ...c, password: p.password, updatedAt: now } : c))
      : [...list, { id: crypto.randomUUID(), origin: p.origin, username: p.username, password: p.password,
        autofill: true, autoSubmit: false, createdAt: now, updatedAt: now }];
    await chrome.storage.local.set({ [KEY]: next });
  }

  const hostLabel = (origin) => {
    try { return new URL(origin).hostname; } catch (_) { return origin; }
  };

  // ── Messages ────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message && message.type;
    if (typeof type !== 'string' || !type.startsWith('CRED_')) return false;
    const origin = senderOrigin(sender);
    if (!origin) {
      sendResponse({ ok: false });
      return false;
    }

    (async () => {
      switch (type) {
        case 'CRED_LIST': {
          const accounts = (await forOrigin(origin)).map((c) => ({
            id: c.id,
            username: c.username || '',
            autofill: c.autofill !== false,
            autoSubmit: Boolean(c.autoSubmit),
          }));
          return { ok: true, accounts };
        }
        case 'CRED_GET': {
          const c = (await forOrigin(origin)).find((x) => x.id === message.id);
          return c ? { ok: true, username: c.username || '', password: c.password || '' } : { ok: false };
        }
        case 'CRED_MASK_VALUES': {
          const values = [];
          (await forOrigin(origin)).forEach((c) => {
            if (c.username) values.push(c.username);
            if (c.password) values.push(c.password);
          });
          return { ok: true, values };
        }
        case 'CRED_SCAN_TEXT': {
          const text = String(message.text || '').slice(0, 20000);
          return { ok: true, findings: text ? scanText(text, await loadAll()) : [] };
        }
        case 'CRED_AUTO_SUBMITTED':
          global.PrivSightRunner?.noteAutoSubmit?.(sender.tab.id, sender.url);
          return { ok: true };
        case 'CRED_NOTE_IDENTIFIER': {
          // Email / username step of a two-step login: remembered for its password step
          const username = String(message.username || '').trim().slice(0, 256);
          if (username) identifiers.set(sender.tab.id, { origin, username, at: Date.now() });
          return { ok: true };
        }
        case 'CRED_CAPTURE': {
          const p = await capture(sender.tab.id, origin, message.username, message.password, message.doc);
          return { ok: true, pendingId: p ? p.id : null };
        }
        case 'CRED_PENDING_GET': {
          // Same tab only; shown once. The password itself never comes back.
          const p = livePending(sender.tab.id);
          if (!p || p.shown || (message.id && message.id !== p.id)) return { ok: true, pending: null };
          if (message.notFromDoc && p.doc === message.notFromDoc) return { ok: true, pending: null };
          p.shown = true;
          return {
            ok: true,
            pending: { id: p.id, mode: p.mode, host: hostLabel(p.origin), origin: p.origin,
              sameOrigin: p.origin === origin, username: p.username, passwordLength: p.password.length },
          };
        }
        case 'CRED_PENDING_RESOLVE': {
          const p = livePending(sender.tab.id);
          if (!p || p.id !== message.id) return { ok: false };
          pending.delete(sender.tab.id);
          if (message.decision === 'save') {
            await savePending(p);
            return { ok: true, saved: true };
          }
          if (message.decision === 'not_now') declined.add(`${p.origin}\n${p.username.toLowerCase()}`);
          return { ok: true, saved: false };   // 'not_now' | 'failed' | 'expired': discarded
        }
        default:
          return { ok: false };
      }
    })()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  });
})(self);
