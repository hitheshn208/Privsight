/**
 * content/agent.js with real forms: what is captured (options, on/off, open /
 * closed; nothing for private fields; option labels redacted) and the new
 * SELECT_OPTION / SET_CHECKED actions plus TYPE into rich text and dates.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

const FORM = `<!doctype html><html><head><title>Checkout</title></head><body><form id="f">
  <label for="country">Country</label>
  <select id="country" name="country"><option>India</option><option selected>USA</option><option>United Kingdom</option></select>
  <label for="contact">Contact</label>
  <select id="contact"><option>Call me</option><option>Mail priya.sharma@example.com</option></select>
  <label for="gender">Gender</label>
  <select id="gender"><option>Female</option><option selected>Male</option></select>
  <label><input type="checkbox" id="news" checked> Subscribe to offers</label>
  <label><input type="radio" name="ship" id="std" checked> Standard</label>
  <label><input type="radio" name="ship" id="exp"> Express</label>
  <div role="switch" id="dark" aria-checked="false" aria-label="Dark mode" tabindex="0"></div>
  <div role="combobox" id="size" aria-label="Size" aria-expanded="false" aria-controls="size-list" tabindex="0">Pick a size</div>
  <ul role="listbox" id="size-list" hidden><li role="option" id="opt-m">M</li><li role="option" id="opt-l">L</li></ul>
  <div contenteditable="true" id="msg" aria-label="Message"></div>
  <label for="dep">Departure</label><input type="date" id="dep">
  <button type="button" id="pay">Pay</button>
</form></body></html>`;

// agent.js keeps timers alive in each page: close them all at the end
const pages = [];
after(() => pages.forEach((w) => w.close()));

function boot() {
  const dom = new JSDOM(FORM, { url: 'https://shop.example/checkout', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  pages.push(window);
  // Layout: everything visible in the viewport, except elements that are hidden
  const box = { left: 10, top: 10, right: 210, bottom: 30, width: 200, height: 20, x: 10, y: 10 };
  const shown = (el) => !el.closest('[hidden]');
  window.Element.prototype.getBoundingClientRect = function () { return shown(this) ? { ...box } : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; };
  window.Element.prototype.getClientRects = function () { return shown(this) ? [{ ...box }] : []; };
  window.Element.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.Range.prototype.getClientRects = () => [{ ...box }];
  window.Range.prototype.getBoundingClientRect = () => ({ ...box });
  Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true, get() { return this.getAttribute('contenteditable') === 'true' || this.getAttribute('contenteditable') === ''; },
  });
  // jsdom opacity is "" (Chrome "1")
  const gcs = window.getComputedStyle.bind(window);
  window.getComputedStyle = (el) => new Proxy(gcs(el), { get: (t, k) => (k === 'opacity' ? (t.opacity || '1') : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });

  // jsdom has no PointerEvent (Chrome does)
  if (!window.PointerEvent) window.PointerEvent = window.MouseEvent;
  const listeners = [];
  window.chrome = {
    runtime: {
      id: 'ext', lastError: null,
      getURL: (p) => `chrome-extension://ext/${p}`,
      connect: () => ({ onDisconnect: { addListener() {} }, onMessage: { addListener() {} }, postMessage() {}, disconnect() {} }),
      onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} },
      sendMessage(msg, cb) {
        const reply = msg.type === 'PII_ANALYZE' ? { ok: true, entities: (msg.texts || []).map(() => []), nerUsed: true }
          : msg.type === 'CRED_MASK_VALUES' ? { ok: true, values: [] }
          : { ok: false, error: 'not in tests' };
        if (typeof cb === 'function') setTimeout(() => cb(reply), 0);
        return Promise.resolve(reply);
      },
    },
    storage: { local: { get: (k, cb) => (cb ? cb({}) : Promise.resolve({})), set() {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  window.eval(read('content/redactor.js'));
  window.eval(read('shared/placeholders.js'));
  window.eval(read('content/agent.js'));
  const send = (message) => new Promise((resolve) => {
    let async = false;
    for (const fn of listeners) if (fn(message, { id: 'ext' }, resolve) === true) async = true;
    if (!async) setTimeout(() => resolve(undefined), 0);
  });
  return { window, send, doc: window.document };
}

async function capture(b) {
  const resp = await b.send({ type: 'CAPTURE_STATE' });
  assert.equal(resp?.ok, true, `capture failed: ${resp?.error}`);
  return resp.data;
}
const byLabel = (dom, label) => dom.find((e) => (e.aria_label || e.text || '').includes(label));

test('capture: dropdown options + choice, on/off, open/closed; nothing for private fields', async () => {
  const b = boot();
  const data = await capture(b);
  const dom = data.sanitized_dom;

  const country = byLabel(dom, 'Country');
  assert.deepEqual([...country.options], ['India', 'USA', 'United Kingdom']);
  assert.equal(country.selected, 'USA');

  const contact = byLabel(dom, 'Contact');
  assert.ok(!JSON.stringify(contact.options).includes('priya.sharma@example.com'), 'PII in an option label is redacted');

  const gender = byLabel(dom, 'Gender');
  assert.equal(gender.options, null, 'private field: no options');
  assert.equal(gender.selected, null, 'private field: no choice');

  assert.equal(byLabel(dom, 'Subscribe').checked, true);
  assert.equal(byLabel(dom, 'Standard').checked, true);
  assert.equal(byLabel(dom, 'Express').checked, false);
  assert.equal(byLabel(dom, 'Dark mode').checked, false);
  const size = byLabel(dom, 'Size');
  assert.equal(size.expanded, false);
  const msg = byLabel(dom, 'Message');
  assert.equal(msg.input_type, 'richtext', 'rich-text editor collected');

  // Screenshot masking must not have changed the real form
  assert.equal(b.doc.getElementById('news').checked, true);
  assert.equal(b.doc.getElementById('country').value, 'USA');
});

async function act(b, data, label, action) {
  const target = byLabel(data.sanitized_dom, label);
  assert.ok(target, `element ${label} captured`);
  return b.send({ type: 'EXECUTE_ACTION', action: { ...action, data_hint: target.data_hint, element_id: String(target.mark_id), snapshot_id: data.snapshot_id } });
}

test('SELECT_OPTION on a native select: changes the value and fires change', async () => {
  const b = boot();
  const data = await capture(b);
  let changed = 0;
  b.doc.getElementById('country').addEventListener('change', () => { changed += 1; });
  const resp = await act(b, data, 'Country', { type: 'SELECT_OPTION', option: 'india' });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(b.doc.getElementById('country').value, 'India');
  assert.equal(changed, 1);

  const bad = await act(b, await capture(b), 'Country', { type: 'SELECT_OPTION', option: 'Mars' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No option "Mars".*India, USA, United Kingdom/);
});

test('SELECT_OPTION on a custom dropdown: opens it, then clicks the option', async () => {
  const b = boot();
  const combo = b.doc.getElementById('size');
  combo.addEventListener('click', () => {
    combo.setAttribute('aria-expanded', 'true');
    b.doc.getElementById('size-list').hidden = false;
  });
  let picked = null;
  b.doc.getElementById('size-list').addEventListener('click', (e) => { picked = e.target.textContent; });
  const resp = await act(b, await capture(b), 'Size', { type: 'SELECT_OPTION', option: 'L' });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(combo.getAttribute('aria-expanded'), 'true', 'opened');
  assert.equal(picked, 'L');
});

test('SET_CHECKED only clicks when the state differs', async () => {
  const b = boot();
  let clicks = 0;
  b.doc.getElementById('news').addEventListener('click', () => { clicks += 1; });
  let data = await capture(b);
  assert.equal((await act(b, data, 'Subscribe', { type: 'SET_CHECKED', checked: true })).ok, true);
  assert.equal(clicks, 0, 'already ticked: untouched');
  data = await capture(b);
  await act(b, data, 'Subscribe', { type: 'SET_CHECKED', checked: false });
  assert.equal(clicks, 1);
  assert.equal(b.doc.getElementById('news').checked, false);

  // An ARIA switch
  const dark = b.doc.getElementById('dark');
  dark.addEventListener('click', () => dark.setAttribute('aria-checked', String(dark.getAttribute('aria-checked') !== 'true')));
  await act(b, await capture(b), 'Dark mode', { type: 'SET_CHECKED', checked: true });
  assert.equal(dark.getAttribute('aria-checked'), 'true');
});

test('TYPE: rich-text editor, date input, and a select no longer crashes', async () => {
  const b = boot();
  let inputs = 0;
  b.doc.getElementById('msg').addEventListener('input', () => { inputs += 1; });
  const r1 = await act(b, await capture(b), 'Message', { type: 'TYPE', text: 'hello there' });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(b.doc.getElementById('msg').textContent, 'hello there');
  assert.ok(inputs >= 1, 'the page heard the typing');

  const r2 = await act(b, await capture(b), 'Departure', { type: 'TYPE', text: '2026-12-15' });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(b.doc.getElementById('dep').value, '2026-12-15');

  const r3 = await act(b, await capture(b), 'Country', { type: 'TYPE', text: 'United Kingdom' });
  assert.equal(r3.ok, true, r3.error);
  assert.equal(b.doc.getElementById('country').value, 'United Kingdom');
});

test('session client: form state goes to the backend, private fields stay null', async () => {
  const b = boot();
  const data = await capture(b);
  const vm = await import('node:vm');
  const sandbox = { console: { log() {}, warn() {}, error() {}, debug() {} }, setTimeout, clearTimeout, Date, JSON, Promise, Math, URL,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } }, runtime: {} } };
  sandbox.window = sandbox;
  vm.runInNewContext(read('sidepanel/session.js'), sandbox);
  const els = sandbox.AgentBackendClient.toBackendElements(data.sanitized_dom);
  const country = els.find((e) => e.aria_label === 'Country');
  assert.deepEqual([...country.options], ['India', 'USA', 'United Kingdom']);
  assert.equal(country.selected, 'USA');
  assert.equal(els.find((e) => (e.aria_label || '').includes('Subscribe')).checked, true);
  const gender = els.find((e) => e.aria_label === 'Gender');
  assert.equal(gender.options, null);
  assert.ok(!JSON.stringify(els).includes('Male'), 'private choice never sent');
  assert.ok(els.every((e) => e.value === null), 'typed values never sent');
});
