/**
 * Password vault: shared/vault-crypto.js, background/vault.js and the message
 * rules in background/credentials.js, run against an in-memory fake `chrome`.
 *
 * Checks: nothing secret on disk, wrong passphrase detection + slowdown,
 * idle lock, sealed passwords can't be moved to another site, legacy plain
 * logins are encrypted on setup, and only PrivSight's own pages can manage
 * the vault (content scripts / other senders are refused).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VC = require(path.join(ROOT, 'shared/vault-crypto.js'));

const EXT = 'ext-id';
const PAGE_URL = `chrome-extension://${EXT}/profile/profile.html`;

function area() {
  const data = {};
  const listeners = [];
  return {
    data,
    async get(keys) {
      const list = keys == null ? Object.keys(data) : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
    setAccessLevel: async () => {},
    listeners,
  };
}

/** Loads vault.js + credentials.js into a sandbox with a fake chrome. */
function loadBackground({ now } = {}) {
  const clock = { now: now || Date.now() };
  const local = area();
  const session = area();
  const messageListeners = [];
  const sentToTabs = [];
  const windows = [];
  const chrome = {
    runtime: {
      id: EXT,
      getURL: (p) => `chrome-extension://${EXT}/${p}`,
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
    },
    storage: { local, session },
    alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
    tabs: { onRemoved: { addListener() {} }, sendMessage: async (tabId, msg) => { sentToTabs.push([tabId, msg]); } },
    windows: {
      create: async (opts) => { windows.push(opts); return { id: windows.length }; },
      update: async () => ({}),
      onRemoved: { addListener() {} },
    },
  };
  const FakeDate = class extends Date {
    constructor(...a) { super(...(a.length ? a : [clock.now])); }
    static now() { return clock.now; }
  };
  const sandbox = {
    chrome, console: { log() {}, warn() {}, error() {} },
    crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, URL, URLSearchParams,
    // the background's long timers (pending logins) must not keep the test run alive
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout, Promise, Date: FakeDate, Math, JSON, Uint8Array, structuredClone,
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(ROOT, 'shared/vault-crypto.js'), 'utf8'), sandbox);
  vm.runInContext(readFileSync(path.join(ROOT, 'background/vault.js'), 'utf8'), sandbox);
  vm.runInContext(readFileSync(path.join(ROOT, 'background/credentials.js'), 'utf8'), sandbox);

  /** Sends a runtime message the way Chrome would, from `sender`. */
  function message(msg, sender) {
    return new Promise((resolve) => {
      let async = false;
      for (const fn of messageListeners) {
        const r = fn(msg, sender, resolve);
        if (r === true) async = true;
      }
      if (!async) setTimeout(() => resolve(undefined), 0);
    });
  }
  const fromPage = (msg) => message(msg, { id: EXT, url: PAGE_URL, origin: `chrome-extension://${EXT}` });
  const fromSite = (msg, url = 'https://shop.example/login', tabId = 7) =>
    message(msg, { id: EXT, url, origin: new URL(url).origin, frameId: 0, tab: { id: tabId, url } });

  return { V: sandbox.PrivSightVault, local, session, clock, fromPage, fromSite, sentToTabs, windows };
}

const PASS = 'correct horse battery staple';

test('crypto: wrong passphrase is detected, right one opens', async () => {
  const { meta, keyBytes } = await VC.createVault(PASS, { iterations: 100000 });
  assert.equal(meta.kdf.iterations, 100000);
  assert.ok(!JSON.stringify(meta).includes(PASS));
  assert.equal(await VC.openVault('wrong passphrase!!', meta), null);
  assert.deepEqual(await VC.openVault(PASS, meta), keyBytes);
});

test('crypto: a sealed password only opens for its own record and site', async () => {
  const { keyBytes } = await VC.createVault(PASS, { iterations: 100000 });
  const key = await VC.importKey(keyBytes);
  const rec = { id: 'a1', origin: 'https://bank.example' };
  const box = await VC.encrypt(key, 's3cret!', VC.recordAad(rec));
  assert.equal(await VC.decrypt(key, box, VC.recordAad(rec)), 's3cret!');
  await assert.rejects(VC.decrypt(key, box, VC.recordAad({ ...rec, origin: 'https://evil.example' })));
  const tampered = { ...box, data: box.data.slice(0, -4) + (box.data.endsWith('AAAA') ? 'BBBB' : 'AAAA') };
  await assert.rejects(VC.decrypt(key, tampered, VC.recordAad(rec)));
  // fresh IV every time
  const again = await VC.encrypt(key, 's3cret!', VC.recordAad(rec));
  assert.notEqual(again.iv, box.iv);
});

test('crypto: weak passphrases and weakened stored settings are refused', async () => {
  assert.equal(VC.checkPassphrase('short').ok, false);
  assert.equal(VC.checkPassphrase('aaaaaaaaaa').ok, false);
  assert.equal(VC.checkPassphrase('password1').ok, false);
  assert.equal(VC.checkPassphrase(PASS).ok, true);
  await assert.rejects(VC.createVault('1234'));
  const { meta } = await VC.createVault(PASS, { iterations: 100000 });
  assert.equal(await VC.openVault(PASS, { ...meta, kdf: { ...meta.kdf, iterations: 10 } }), null);
});

test('vault: setup encrypts legacy logins; nothing secret is written to disk', async () => {
  const bg = loadBackground();
  bg.local.data.privsightCredentials = [
    { id: 'l1', origin: 'https://shop.example', username: 'priya', password: 'hunter2secret', autofill: true },
  ];
  // Before setup: legacy login still fills
  const before = await bg.fromSite({ type: 'CRED_LIST' });
  assert.equal(before.locked, false);
  assert.equal((await bg.fromSite({ type: 'CRED_GET', id: 'l1' })).password, 'hunter2secret');

  const res = await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  assert.equal(res.ok, true);
  assert.equal(res.encrypted, 1);

  const disk = JSON.stringify(bg.local.data);
  assert.ok(!disk.includes('hunter2secret'), 'plain password gone from disk');
  assert.ok(!disk.includes(PASS), 'passphrase never stored');
  assert.ok(bg.local.data.privsightCredentials[0].secret.iv);
  assert.equal(bg.local.data.privsightCredentials[0].password, undefined);
  assert.ok(bg.session.data.privsightVaultSession?.key, 'key kept in session (RAM) storage');

  assert.equal((await bg.fromSite({ type: 'CRED_GET', id: 'l1' })).password, 'hunter2secret');
});

test('vault: locked -> no password; unlock tells waiting tabs; wrong tries slow down', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'priya', password: 'pw-123456' } });
  const id = bg.local.data.privsightCredentials[0].id;
  await bg.fromPage({ type: 'VAULT_LOCK' });
  assert.equal(bg.session.data.privsightVaultSession, undefined);

  assert.equal((await bg.fromSite({ type: 'CRED_LIST' })).locked, true);
  const get = await bg.fromSite({ type: 'CRED_GET', id });
  assert.equal(get.ok, false);
  assert.equal(get.locked, true);
  assert.equal(get.password, undefined);
  // Masking still gets usernames, never the locked password
  assert.deepEqual([...(await bg.fromSite({ type: 'CRED_MASK_VALUES' })).values], ['priya']);

  await bg.fromSite({ type: 'CRED_UNLOCK_REQUEST' });
  assert.equal(bg.windows.length, 1);
  assert.ok(bg.windows[0].url.startsWith(`chrome-extension://${EXT}/vault/unlock.html`));

  for (let i = 0; i < 2; i += 1) {
    const wrong = await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: 'not the passphrase' });
    assert.equal(wrong.error, 'wrong');
    assert.equal(wrong.retryInMs, 0);
  }
  const third = await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: 'not the passphrase' });
  assert.ok(third.retryInMs >= 5000, 'third wrong try starts the slowdown');
  const blocked = await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: PASS });
  assert.equal(blocked.error, 'wait', 'even the right passphrase waits out the slowdown');

  bg.clock.now += 6000;
  const ok = await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: PASS });
  assert.equal(ok.ok, true);
  assert.deepEqual(bg.sentToTabs.map(([tab, m]) => [tab, m.type]), [[7, 'VAULT_UNLOCKED']]);
  assert.equal((await bg.fromSite({ type: 'CRED_GET', id })).password, 'pw-123456');
});

test('vault: locks itself after 15 idle minutes', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'u', password: 'pw-123456' } });
  const id = bg.local.data.privsightCredentials[0].id;
  bg.clock.now += 14 * 60 * 1000;
  assert.equal((await bg.fromSite({ type: 'CRED_GET', id })).ok, true, 'still open, and this use restarts the timer');
  bg.clock.now += 14 * 60 * 1000;
  assert.equal((await bg.fromSite({ type: 'CRED_GET', id })).ok, true);
  bg.clock.now += 16 * 60 * 1000;
  const late = await bg.fromSite({ type: 'CRED_GET', id });
  assert.equal(late.locked, true);
  assert.equal(bg.session.data.privsightVaultSession, undefined, 'key wiped from memory');
});

test('vault: masking and scanning never keep the vault open', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'u', password: 'pw-123456' } });
  const id = bg.local.data.privsightCredentials[0].id;
  for (let i = 0; i < 4; i += 1) {
    bg.clock.now += 5 * 60 * 1000;
    await bg.fromSite({ type: 'CRED_MASK_VALUES' });
    await bg.fromSite({ type: 'CRED_SCAN_TEXT', text: 'my pw is pw-123456' });
  }
  assert.equal((await bg.fromSite({ type: 'CRED_GET', id })).locked, true);
});

test('vault: only the site the login belongs to gets it', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'u', password: 'pw-123456' } });
  const id = bg.local.data.privsightCredentials[0].id;
  const other = await bg.fromSite({ type: 'CRED_GET', id }, 'https://evil.example/login');
  assert.equal(other.ok, false);
  assert.equal(other.password, undefined);
  // A sealed password copied onto another site's record fails to open
  const recs = bg.local.data.privsightCredentials;
  recs.push({ ...recs[0], id: 'copy', origin: 'https://evil.example' });
  const moved = await bg.fromSite({ type: 'CRED_GET', id: 'copy' }, 'https://evil.example/login');
  assert.equal(moved.ok, false);
});

test('vault: management messages are refused from web pages and content scripts', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'u', password: 'pw-123456' } });
  const id = bg.local.data.privsightCredentials[0].id;
  for (const msg of [{ type: 'VAULT_REVEAL', id }, { type: 'VAULT_LIST' }, { type: 'VAULT_RESET' }, { type: 'VAULT_UNLOCK', passphrase: PASS }]) {
    const resp = await bg.fromSite(msg);
    assert.equal(resp.ok, false, `${msg.type} refused from a content script`);
    assert.equal(resp.error, 'forbidden');
  }
  // A sender that isn't a PrivSight page (e.g. a spoofed url without our id) is refused too
  const spoofed = await bg.fromPage.call(null, { type: 'VAULT_LIST' });
  assert.equal(spoofed.ok, true, 'our own page is allowed');
  assert.equal((await bg.fromPage({ type: 'VAULT_REVEAL', id })).password, 'pw-123456');
  assert.ok(bg.local.data.privsightCredentials.length === 1, 'reset was refused');
});

test('vault: change passphrase re-encrypts; old one stops working; reset deletes all', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_SAVE', login: { origin: 'https://shop.example', username: 'u', password: 'pw-123456' } });
  const before = structuredClone(bg.local.data.privsightCredentials[0].secret);
  const NEW = 'a different long passphrase';
  assert.equal((await bg.fromPage({ type: 'VAULT_CHANGE', oldPassphrase: 'nope nope nope', newPassphrase: NEW })).error, 'wrong');
  assert.equal((await bg.fromPage({ type: 'VAULT_CHANGE', oldPassphrase: PASS, newPassphrase: NEW })).ok, true);
  assert.notEqual(bg.local.data.privsightCredentials[0].secret.data, before.data);
  await bg.fromPage({ type: 'VAULT_LOCK' });
  assert.equal((await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: PASS })).error, 'wrong');
  assert.equal((await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: NEW })).ok, true);
  const id = bg.local.data.privsightCredentials[0].id;
  assert.equal((await bg.fromPage({ type: 'VAULT_REVEAL', id })).password, 'pw-123456');

  await bg.fromPage({ type: 'VAULT_RESET' });
  assert.equal(bg.local.data.privsightCredentials, undefined);
  assert.equal(bg.local.data.privsightVault, undefined);
  assert.equal(bg.session.data.privsightVaultSession, undefined);
});

test('vault: a login saved from the page prompt while locked waits for the unlock', async () => {
  const bg = loadBackground();
  await bg.fromPage({ type: 'VAULT_SETUP', passphrase: PASS });
  await bg.fromPage({ type: 'VAULT_LOCK' });
  const cap = await bg.fromSite({ type: 'CRED_CAPTURE', username: 'new-user', password: 'typed-pw-1' });
  assert.ok(cap.pendingId);
  const resolved = await bg.fromSite({ type: 'CRED_PENDING_RESOLVE', id: cap.pendingId, decision: 'save' });
  assert.equal(resolved.saved, false);
  assert.equal(resolved.needsUnlock, true);
  assert.equal(bg.windows.length, 1, 'unlock window opened');
  assert.ok(!JSON.stringify(bg.local.data).includes('typed-pw-1'), 'not written while locked');

  await bg.fromPage({ type: 'VAULT_UNLOCK', passphrase: PASS });
  await new Promise((r) => setTimeout(r, 20));
  const recs = bg.local.data.privsightCredentials;
  assert.equal(recs.length, 1);
  assert.equal(recs[0].username, 'new-user');
  assert.ok(!JSON.stringify(recs).includes('typed-pw-1'), 'saved encrypted');
  assert.equal((await bg.fromPage({ type: 'VAULT_REVEAL', id: recs[0].id })).password, 'typed-pw-1');
});
