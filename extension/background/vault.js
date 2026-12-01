/**
 * PrivSight — Saved-logins vault (background/vault.js)
 *
 * Owns the saved-login records and the key that opens them.
 *
 *   chrome.storage.local   privsightVault        { v, kdf: {salt, iterations}, check }   (no secrets)
 *                          privsightCredentials  [{ id, origin, username, secret: {iv, data}, autofill, autoSubmit, ... }]
 *                          privsightVaultThrottle { fails, until }   wrong-passphrase slowdown
 *   chrome.storage.session privsightVaultSession { key, lastUsed }    the unlocked key: RAM only,
 *                          gone when Chrome closes, never readable by pages or content scripts
 *
 * The vault locks itself after IDLE_MS without a fill / reveal / edit, and
 * on "Lock now". Passwords are decrypted only here, one at a time, when needed.
 * Records saved before the vault existed ("legacy", plain `password`) keep
 * working until a passphrase is set; setting it encrypts them and deletes the
 * plain copies.
 */
(function (global) {
  'use strict';

  const C = global.PrivSightVaultCrypto;
  const KEY = 'privsightCredentials';
  const META_KEY = 'privsightVault';
  const SESSION_KEY = 'privsightVaultSession';
  const THROTTLE_KEY = 'privsightVaultThrottle';
  const IDLE_MS = 15 * 60 * 1000;
  const TOUCH_EVERY_MS = 30 * 1000;
  const ALARM = 'privsight-vault-lock';

  // Session storage is trusted-contexts-only by default; make it explicit.
  try {
    const p = chrome.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_) {}

  class VaultLocked extends Error {
    constructor() { super('The vault is locked'); this.locked = true; }
  }

  // One vault operation at a time (unlock attempts can't race the throttle)
  let queue = Promise.resolve();
  function serial(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  const listeners = new Set();
  function emit(event) {
    listeners.forEach((fn) => { try { fn(event); } catch (_) {} });
  }

  // ── Storage helpers ─────────────────────────────────────────
  async function getMeta() {
    const items = await chrome.storage.local.get(META_KEY);
    return items[META_KEY] || null;
  }

  function normalizeOrigin(value) {
    try {
      const url = new URL(String(value || '').trim());
      return /^https?:$/.test(url.protocol) ? url.origin : null;
    } catch (_) {
      return null;
    }
  }

  async function loadRecords() {
    const items = await chrome.storage.local.get(KEY);
    const list = Array.isArray(items[KEY]) ? items[KEY] : [];
    return list.filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && normalizeOrigin(c.origin) === c.origin);
  }

  const isLegacy = (c) => !c.secret && typeof c.password === 'string';
  const sameUser = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  // ── The key (RAM only) ──────────────────────────────────────
  let cached = null;   // { raw, key }: avoids re-importing on every use

  async function readSession() {
    try {
      const items = await chrome.storage.session.get(SESSION_KEY);
      return items[SESSION_KEY] || null;
    } catch (_) {
      return null;
    }
  }

  async function storeSession(raw, force) {
    const now = Date.now();
    await chrome.storage.session.set({ [SESSION_KEY]: { key: raw, lastUsed: now } });
    try { chrome.alarms?.create(ALARM, { when: now + IDLE_MS + 1000 }); } catch (_) {}
    if (force) cached = null;
  }

  /** The unlocked key, or null. `touch` (a real use) restarts the idle timer. */
  async function getKey({ touch = true } = {}) {
    const s = await readSession();
    if (!s || !s.key) { cached = null; return null; }
    if (Date.now() - Number(s.lastUsed || 0) > IDLE_MS) {
      await lockNow('idle');
      return null;
    }
    if (!cached || cached.raw !== s.key) cached = { raw: s.key, key: await C.importKey(C.unb64(s.key)) };
    if (touch && Date.now() - Number(s.lastUsed || 0) > TOUCH_EVERY_MS) await storeSession(s.key);
    return cached.key;
  }

  async function lockNow(reason) {
    const wasOpen = Boolean(await readSession());
    cached = null;
    await chrome.storage.session.remove(SESSION_KEY).catch(() => {});
    try { chrome.alarms?.clear(ALARM); } catch (_) {}
    if (wasOpen) emit({ type: 'locked', reason: reason || 'manual' });
  }

  if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM) getKey({ touch: false }).catch(() => {});   // locks when idle long enough
    });
  }

  // ── Wrong-passphrase slowdown ───────────────────────────────
  const delayFor = (fails) => (fails < 3 ? 0 : Math.min(5 * 60 * 1000, 5000 * 2 ** (fails - 3)));

  async function readThrottle() {
    const items = await chrome.storage.local.get(THROTTLE_KEY);
    const t = items[THROTTLE_KEY] || {};
    return { fails: Number(t.fails) || 0, until: Number(t.until) || 0 };
  }

  /** Passphrase -> key bytes, counting failures. Returns { raw } or { error, retryInMs }. */
  async function checkedOpen(passphrase, meta) {
    const t = await readThrottle();
    if (Date.now() < t.until) return { error: 'wait', retryInMs: t.until - Date.now() };
    const raw = await C.openVault(passphrase, meta);
    if (!raw) {
      const fails = t.fails + 1;
      const wait = delayFor(fails);
      await chrome.storage.local.set({ [THROTTLE_KEY]: { fails, until: Date.now() + wait } });
      return { error: 'wrong', retryInMs: wait, fails };
    }
    await chrome.storage.local.remove(THROTTLE_KEY);
    return { raw };
  }

  // ── Sealing records ─────────────────────────────────────────
  async function seal(key, record, password) {
    return { ...record, secret: await C.encrypt(key, password, C.recordAad(record)), password: undefined };
  }

  const clean = (record) => {
    const out = { ...record };
    delete out.password;
    return out;
  };

  /** Encrypts plain (legacy) records with `key`; returns the new list and how many changed. */
  async function sealLegacy(key, list) {
    let changed = 0;
    const next = [];
    for (const c of list) {
      if (isLegacy(c)) {
        next.push(clean(await seal(key, c, c.password)));
        changed += 1;
      } else {
        next.push(c);
      }
    }
    return { next, changed };
  }

  // ── Public API ──────────────────────────────────────────────
  async function status() {
    const [meta, session, list, throttle] = await Promise.all([getMeta(), readSession(), loadRecords(), readThrottle()]);
    const unlocked = Boolean(meta && session && session.key && Date.now() - Number(session.lastUsed || 0) <= IDLE_MS);
    return {
      exists: Boolean(meta),
      unlocked,
      count: list.length,
      legacy: list.filter(isLegacy).length,
      idleMinutes: IDLE_MS / 60000,
      retryInMs: Math.max(0, throttle.until - Date.now()),
    };
  }

  /** True when saved passwords can be read right now (vault open, or no vault yet). */
  async function isLocked() {
    // Two reads (not status()'s four): this runs on every login-page load
    const [meta, session] = await Promise.all([getMeta(), readSession()]);
    const open = Boolean(session && session.key && Date.now() - Number(session.lastUsed || 0) <= IDLE_MS);
    return Boolean(meta) && !open;
  }

  function setup(passphrase) {
    return serial(async () => {
      if (await getMeta()) return { ok: false, error: 'exists' };
      const check = C.checkPassphrase(passphrase);
      if (!check.ok) return { ok: false, error: 'weak', message: check.reason };
      const { meta, keyBytes } = await C.createVault(passphrase);
      const key = await C.importKey(keyBytes);
      const { next, changed } = await sealLegacy(key, await loadRecords());
      // One write: the vault and the encrypted records appear together, plain copies are gone
      await chrome.storage.local.set({ [META_KEY]: meta, [KEY]: next });
      await chrome.storage.local.remove(THROTTLE_KEY);
      await storeSession(C.b64(keyBytes), true);
      emit({ type: 'unlocked' });
      return { ok: true, encrypted: changed };
    });
  }

  function unlock(passphrase) {
    return serial(async () => {
      const meta = await getMeta();
      if (!meta) return { ok: false, error: 'no_vault' };
      const res = await checkedOpen(passphrase, meta);
      if (!res.raw) return { ok: false, ...res };
      const key = await C.importKey(res.raw);
      const { next, changed } = await sealLegacy(key, await loadRecords());
      if (changed) await chrome.storage.local.set({ [KEY]: next });
      await storeSession(C.b64(res.raw), true);
      emit({ type: 'unlocked' });
      return { ok: true };
    });
  }

  function lock() {
    return serial(() => lockNow('manual'));
  }

  function change(oldPassphrase, newPassphrase) {
    return serial(async () => {
      const meta = await getMeta();
      if (!meta) return { ok: false, error: 'no_vault' };
      const check = C.checkPassphrase(newPassphrase);
      if (!check.ok) return { ok: false, error: 'weak', message: check.reason };
      const res = await checkedOpen(oldPassphrase, meta);
      if (!res.raw) return { ok: false, ...res };
      const oldKey = await C.importKey(res.raw);
      const created = await C.createVault(newPassphrase);
      const newKey = await C.importKey(created.keyBytes);
      const next = [];
      for (const c of await loadRecords()) {
        const password = isLegacy(c) ? c.password : await C.decrypt(oldKey, c.secret, C.recordAad(c));
        next.push(clean(await seal(newKey, c, password)));
      }
      await chrome.storage.local.set({ [META_KEY]: created.meta, [KEY]: next });
      await storeSession(C.b64(created.keyBytes), true);
      emit({ type: 'unlocked' });
      return { ok: true };
    });
  }

  /** Forgot the passphrase: deletes the vault and every saved login. */
  function reset() {
    return serial(async () => {
      await chrome.storage.local.remove([META_KEY, KEY, THROTTLE_KEY]);
      await lockNow('reset');
      return { ok: true };
    });
  }

  /** Records without any secret (safe to list while locked). */
  async function list() {
    return (await loadRecords()).map((c) => ({
      id: c.id, origin: c.origin, username: c.username || '',
      autofill: c.autofill !== false, autoSubmit: Boolean(c.autoSubmit),
      createdAt: c.createdAt || 0, updatedAt: c.updatedAt || 0, legacy: isLegacy(c),
    }));
  }

  /** The password of one record. Throws VaultLocked when it can't be opened now. */
  async function passwordOf(record, { touch = true } = {}) {
    if (isLegacy(record)) {
      if (await getMeta()) throw new VaultLocked();   // should have been sealed on unlock
      return record.password;
    }
    const key = await getKey({ touch });
    if (!key) throw new VaultLocked();
    return C.decrypt(key, record.secret, C.recordAad(record));
  }

  /** Like passwordOf, but null instead of throwing (for masking / scanning, which don't keep the vault open). */
  async function passwordOrNull(record) {
    try {
      return await passwordOf(record, { touch: false });
    } catch (_) {
      return null;
    }
  }

  async function recordsFor(origin) {
    return (await loadRecords()).filter((c) => c.origin === origin);
  }

  async function reveal(id) {
    const c = (await loadRecords()).find((x) => x.id === id);
    if (!c) return { ok: false, error: 'not_found' };
    if (!(await getMeta())) return { ok: false, error: 'no_vault' };
    try {
      return { ok: true, password: await passwordOf(c) };
    } catch (err) {
      return { ok: false, error: err.locked ? 'locked' : 'damaged' };
    }
  }

  /**
   * Adds or edits a login (vault must be set up and unlocked).
   * fields: { id?, origin, username, password?, autofill?, autoSubmit? }
   * Without `password`, an edit keeps the current one.
   */
  function saveLogin(fields) {
    return serial(async () => {
      if (!(await getMeta())) return { ok: false, error: 'no_vault' };
      const key = await getKey();
      if (!key) return { ok: false, error: 'locked' };
      const list = await loadRecords();
      const existing = fields.id ? list.find((c) => c.id === fields.id) : null;
      if (fields.id && !existing) return { ok: false, error: 'not_found' };
      const origin = normalizeOrigin(fields.origin ?? existing?.origin);
      if (!origin) return { ok: false, error: 'bad_origin' };
      const username = String(fields.username ?? existing?.username ?? '').trim().slice(0, 256);
      if (list.some((c) => c.id !== existing?.id && c.origin === origin && sameUser(c.username, username))) {
        return { ok: false, error: 'duplicate' };
      }
      let password = typeof fields.password === 'string' && fields.password ? fields.password : null;
      if (password && password.length > 512) return { ok: false, error: 'too_long' };
      if (!existing && !password) return { ok: false, error: 'no_password' };
      if (existing && !password && origin !== existing.origin) {
        // The seal includes the site: moving a login re-seals its password
        try { password = await passwordOf(existing); } catch (_) { return { ok: false, error: 'damaged' }; }
      }

      const now = Date.now();
      const base = {
        ...(existing || { id: crypto.randomUUID(), createdAt: now }),
        origin,
        username,
        autofill: fields.autofill ?? existing?.autofill ?? true,
        autoSubmit: fields.autoSubmit ?? existing?.autoSubmit ?? false,
        updatedAt: now,
      };
      const record = clean(password ? await seal(key, base, password) : base);
      const next = existing ? list.map((c) => (c.id === existing.id ? record : c)) : [...list, record];
      await chrome.storage.local.set({ [KEY]: next });
      return { ok: true, id: record.id };
    });
  }

  function removeLogin(id) {
    return serial(async () => {
      if (await getMeta() && !(await getKey())) return { ok: false, error: 'locked' };
      const list = await loadRecords();
      await chrome.storage.local.set({ [KEY]: list.filter((c) => c.id !== id) });
      return { ok: true };
    });
  }

  global.PrivSightVault = Object.freeze({
    status, isLocked, setup, unlock, lock, change, reset,
    list, recordsFor, loadRecords, passwordOf, passwordOrNull, reveal, saveLogin, removeLogin,
    normalizeOrigin, sameUser,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    IDLE_MS,
  });
})(self);
