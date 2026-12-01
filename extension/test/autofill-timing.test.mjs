/**
 * content/credential-autofill.js startup: runs at document_start, asks for
 * the saved logins before the page has finished loading, shows the key as soon
 * as the login form exists, and never fills or submits on its own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(path.join(ROOT, 'content/credential-autofill.js'), 'utf8');
const CONFIG = readFileSync(path.join(ROOT, 'content/pii-config.js'), 'utf8');

const LOGIN = `<form><input type="email" name="email"><input type="password" name="pw"><button>Sign in</button></form>`;

function setup({ html = '', loading = false, delayMs = 0, locked = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, {
    url: 'https://shop.example/login', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  const sent = [];
  const shadows = [];
  // Closed shadow roots can't be inspected: keep a handle for the test
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (opts) { const r = attach.call(this, { ...opts, mode: 'open' }); shadows.push(r); return r; };
  // jsdom has no layout: treat every element as visible
  window.Element.prototype.getClientRects = function () { return [{ width: 100, height: 20 }]; };
  window.Element.prototype.getBoundingClientRect = function () { return { left: 10, top: 10, right: 210, bottom: 30, width: 200, height: 20 }; };
  // jsdom reports opacity as "" (Chrome: "1")
  const gcs = window.getComputedStyle.bind(window);
  window.getComputedStyle = (el) => { const s = gcs(el); return new Proxy(s, { get: (t, k) => (k === 'opacity' ? (t.opacity || '1') : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) }); };
  if (loading) Object.defineProperty(window.document, 'readyState', { configurable: true, get: () => 'loading' });
  window.chrome = {
    runtime: {
      id: 'ext',
      lastError: null,
      sendMessage(msg, cb) {
        sent.push({ msg, at: Date.now() });
        const reply = msg.type === 'CRED_LIST'
          ? { ok: true, accounts: [{ id: 'a1', username: 'priya@example.com' }], locked }
          : msg.type === 'CRED_GET' ? { ok: true, username: 'priya@example.com', password: 'pw-123456' } : { ok: true };
        setTimeout(() => cb(reply), delayMs);
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } },
  };
  window.eval(CONFIG);
  window.eval(SRC);
  const key = () => shadows[0]?.querySelector('.key');
  return { window, sent, key };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('asks for saved logins immediately, before the page finishes loading', async () => {
  const { window, sent } = setup({ loading: true });
  assert.equal(sent.length, 1, 'CRED_LIST sent at script start');
  assert.equal(sent[0].msg.type, 'CRED_LIST');
  // Page finishes loading later; no second request is needed
  window.document.body.innerHTML = LOGIN;
  Object.defineProperty(window.document, 'readyState', { configurable: true, get: () => 'interactive' });
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(30);
  assert.equal(sent.filter((s) => s.msg.type === 'CRED_LIST').length, 1);
});

test('the key shows right after the form is there (no long wait)', async () => {
  const { key } = setup({ html: LOGIN, delayMs: 5 });
  await wait(40);
  assert.equal(key().style.display, 'grid', 'key visible within ~40 ms');
});

test('a login form added later by the page script is picked up quickly', async () => {
  const { window, key } = setup({ html: '<div id="app"></div>' });
  await wait(20);
  assert.notEqual(key().style.display, 'grid');
  window.document.getElementById('app').innerHTML = LOGIN;
  await wait(250);
  assert.equal(key().style.display, 'grid');
});

test('never fills or submits by itself, locked or not', async () => {
  for (const locked of [false, true]) {
    const { window, sent } = setup({ html: LOGIN, locked });
    let submitted = false;
    window.document.querySelector('form').addEventListener('submit', (e) => { submitted = true; e.preventDefault(); });
    await wait(300);
    assert.equal(window.document.querySelector('input[type=password]').value, '');
    assert.ok(!sent.some((s) => s.msg.type === 'CRED_GET' || s.msg.type === 'CRED_UNLOCK_REQUEST'));
    assert.equal(submitted, false);
  }
});

test('still exports what island.js and credential-save.js use', async () => {
  const { window } = setup({ html: LOGIN });
  assert.equal(typeof window.PrivSightSavedLogin.fill, 'function', 'click-to-fill API still exported');
  assert.equal(typeof window.PrivSightLoginForms.findLogin, 'function', 'form detection still shared with credential-save.js');
});
