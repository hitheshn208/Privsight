/**
 * Review mode: what actually leaves the extension.
 *
 * Builds a page in jsdom, applies the user's review choices through the same
 * code agent.js uses (PrivSightPlaceholders.reviewHooks + DOMRedactor), then
 * sends the result through the real WebSocket client (sidepanel/session.js)
 * with a fake socket that records every byte sent. Checks:
 *   - nothing masked ever appears in the outgoing payload
 *   - nothing the user unmasked is ever replaced
 *   - passwords / cards / Aadhaar stay masked even if "allowed"
 *   - the same value always gets the same placeholder; the map is never sent
 *   - the default path (no review) is unchanged
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PAGE = `<!doctype html><html><head><title>Orders – Priya Sharma</title></head><body><main>
  <p>Email priya.sharma@example.com or call 9876543210.</p>
  <p>Again: priya.sharma@example.com</p>
  <p>Card 4111 1111 1111 1111</p>
  <p>Aadhaar 2345 6789 0124</p>
  <p>Ship to Koramangala, Bangalore</p>
  <p>Owner: Priya Sharma</p>
  <a href="mailto:priya.sharma@example.com" aria-label="Mail priya.sharma@example.com">Mail</a>
  <input type="password" name="pw" value="hunter2secret">
  <button>Pay now</button>
</main></body></html>`;

const MASKED = ['priya.sharma@example.com', '4111 1111 1111 1111', '2345 6789 0124', 'Koramangala', 'Priya Sharma', 'hunter2secret'];
const UNMASKED_PHONE = '9876543210';

function loadDom() {
  const dom = new JSDOM(PAGE);
  // redactor.js expects browser globals
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.NodeFilter = dom.window.NodeFilter;
  return dom;
}

const DOMRedactor = require(path.join(ROOT, 'content/redactor.js'));
const Placeholders = require(path.join(ROOT, 'shared/placeholders.js'));

/** Fake WebSocket that records sent JSON and answers each request. */
function loadSessionClient(sent) {
  class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      setTimeout(() => this.onopen && this.onopen(), 0);
    }
    send(body) {
      sent.push(body);
      const req = JSON.parse(body);
      setTimeout(() => this.onmessage && this.onmessage({
        data: JSON.stringify({ session_id: req.session_id, status: 'running', action: { type: 'scroll', direction: 'down', reason: 'x' }, seq: req.seq }),
      }), 0);
    }
    close() { this.readyState = 3; }
  }
  const sandbox = {
    WebSocket: FakeWebSocket,
    console: { log() {}, warn() {}, error() {}, debug() {} },
    setTimeout, clearTimeout, Date, JSON, Promise, Math, URL,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } }, runtime: {} },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(path.join(ROOT, 'sidepanel/session.js'), 'utf8'), sandbox);
  return sandbox.AgentBackendClient;
}

/** Element list the way agent.js builds it (labels / text only, never form values). */
function elementsOf(document) {
  return Array.from(document.querySelectorAll('a, button, input, p')).map((el, i) => ({
    mark_id: i,
    tag: el.tagName.toLowerCase(),
    text: (el.getAttribute('aria-label') || el.textContent || '').trim() || null,
    name: el.getAttribute('name'),
    placeholder: el.getAttribute('placeholder'),
    aria_label: el.getAttribute('aria-label'),
    value: null,
  }));
}

/**
 * One review capture + page read, exactly as agent.js does it: full redactor
 * with the user's allow list and placeholders, NER terms + custom selections
 * as extra terms. Returns what would be sent and the internal placeholder pairs.
 */
function reviewedCapture(decisions, seed = []) {
  const dom = loadDom();
  const { document } = dom.window;
  const nerTerms = ['Priya Sharma'];
  const hooks = Placeholders.reviewHooks(DOMRedactor, decisions, seed);
  const redactor = new DOMRedactor();
  const result = hooks.run(() => redactor.redactLiveDOM(document.body, { extraTerms: [...nerTerms, ...hooks.custom] }));
  // The password field value is redacted in place too; agent.js never sends values anyway
  const passwordValue = document.querySelector('input[type=password]').value;
  const elements = elementsOf(document);
  const title = hooks.run(() => DOMRedactor.redactString(document.title, null, hooks.terms, null));
  redactor.restoreLiveDOM(result.undoList);

  // read_page path
  const raw = document.querySelector('main').textContent.replace(/\s+/g, ' ').trim();
  const pageText = hooks.run(() => {
    const custom = hooks.custom.length ? DOMRedactor.compileTerms(hooks.custom) : null;
    let out = custom ? DOMRedactor.redactString(raw, null, custom, null) : raw;
    if (hooks.terms) out = DOMRedactor.redactString(out, null, hooks.terms, null);
    return DOMRedactor.redactString(out, null, DOMRedactor.compileTerms(nerTerms), null);
  });
  return { elements, title, pageText, passwordValue, placeholders: hooks.map.added(), document };
}

async function send(AgentBackendClient, capture) {
  await AgentBackendClient.postTaskStart({
    sessionId: 's1', task: 'find my order', elements: capture.elements, screenshotAvailable: false,
    page: { url: 'https://shop.example/orders', title: capture.title },
  });
  await AgentBackendClient.postTaskPageText({ sessionId: 's1', pageText: capture.pageText });
}

const DECISIONS = {
  // The user unmasked the phone, and (wrongly) tried to unmask the card and Aadhaar too
  allow: [UNMASKED_PHONE, '4111 1111 1111 1111', '2345 6789 0124'],
  custom: ['Koramangala'],
  termTypes: [['Priya Sharma', 'NAME'], ['priya.sharma@example.com', 'EMAIL']],
};

test('nothing masked reaches the backend; nothing unmasked is replaced', async () => {
  const capture = reviewedCapture(DECISIONS);
  const sent = [];
  const client = loadSessionClient(sent);
  await send(client, capture);
  const wire = sent.join('\n');

  assert.ok(sent.length >= 2, 'start + page_text were sent');
  for (const value of MASKED) {
    assert.ok(!wire.includes(value), `masked value leaked: ${value}`);
    assert.ok(!wire.toLowerCase().includes(value.toLowerCase()), `masked value leaked (case): ${value}`);
  }
  // Partial leaks of the masked values
  assert.ok(!wire.includes('Koramangala') && !wire.includes('hunter2') && !wire.includes('4111 1111'));

  // The unmasked phone is there, verbatim, in the element text and the page text
  const start = JSON.parse(sent[0]);
  const pageText = JSON.parse(sent[1]).page_text;
  assert.ok(start.snapshot.elements.some((e) => (e.text || '').includes(`call ${UNMASKED_PHONE}.`)));
  assert.ok(pageText.includes(`call ${UNMASKED_PHONE}.`));

  // Masked values became typed placeholders; custom selections too
  assert.match(pageText, /Email \[EMAIL_1\] or call/);
  assert.match(pageText, /Again: \[EMAIL_1\]/);           // same value, same token
  assert.match(pageText, /Ship to \[CUSTOM_1\]/);
  assert.match(pageText, /Owner: \[NAME_1\]/);
  assert.match(start.snapshot.title, /\[NAME_1\]/);
  // Locked types stay masked although they were in the allow list
  assert.match(pageText, /Card \[(?:CARD|AADHAAR)_\d+\]/);
  assert.match(pageText, /Aadhaar \[AADHAAR_\d+\]/);
  assert.notEqual(capture.passwordValue, 'hunter2secret');

  // The placeholder -> value map never travels
  for (const [token, value] of capture.placeholders) {
    assert.ok(wire.includes(token) || !wire.includes(value), `token ${token} handled`);
    assert.ok(!wire.includes(value), `placeholder value leaked: ${value}`);
  }
  assert.ok(!/placeholders|termTypes|"allow"/.test(wire), 'no review internals in the payload');

  // The live page is restored after the capture
  assert.ok(capture.document.body.textContent.includes('priya.sharma@example.com'));
});

test('placeholders stay stable across steps and fill back in locally', () => {
  const first = reviewedCapture(DECISIONS);
  const second = reviewedCapture(DECISIONS, first.placeholders);
  assert.equal(second.placeholders.length, 0, 'no new tokens for known values');
  assert.ok(second.pageText.includes('[EMAIL_1]'));

  const map = new Map(first.placeholders);
  const typed = Placeholders.fillPlaceholders('[EMAIL_1]', map);
  assert.equal(typed, 'priya.sharma@example.com');
  assert.equal(Placeholders.fillPlaceholders('hi [UNKNOWN_9]', map), 'hi [UNKNOWN_9]');
});

test('default path (no review) is unchanged', async () => {
  const dom = loadDom();
  const redactor = new DOMRedactor();
  const res = redactor.redactLiveDOM(dom.window.document.body, { extraTerms: ['Priya Sharma'] });
  const text = dom.window.document.querySelector('main').textContent;
  assert.ok(!/\[[A-Z]+_\d+\]/.test(text), 'no placeholders without review');
  assert.ok(text.includes('[REDACTED]'));
  assert.ok(!text.includes(UNMASKED_PHONE), 'phone is redacted by default');
  redactor.restoreLiveDOM(res.undoList);
});

test('a hand-masked value is never allowed, even if also in the allow list', () => {
  const capture = reviewedCapture({ allow: ['Koramangala', UNMASKED_PHONE], custom: ['Koramangala'], termTypes: [] });
  assert.ok(!capture.pageText.includes('Koramangala'));
  assert.ok(capture.pageText.includes(UNMASKED_PHONE));
});

test('masked labels never show the full value', () => {
  assert.equal(Placeholders.maskLabel('EMAIL', 'priya.sharma@example.com'), 'p•••@e•••.com');
  assert.equal(Placeholders.maskLabel('PHONE', '9876543210'), '9•••0');
  assert.ok(!Placeholders.maskLabel('NAME', 'Priya Sharma').includes('riya'));
});
