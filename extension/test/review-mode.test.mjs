/**
 * content/review-mode.js end to end in jsdom, with the real redactor.js and
 * placeholders.js: start review, unmask / try to unmask, "Redact this", send,
 * then apply the choices exactly as agent.js does (reviewHooks + redactLiveDOM).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

const PAGE = `<!doctype html><html><head><title>Orders</title></head><body><main>
  <p id="email">Email priya.sharma@example.com or call 9876543210.</p>
  <p id="again">Again: priya.sharma@example.com</p>
  <p id="card">Card 4111 1111 1111 1111</p>
  <p id="name">Owner: Priya Sharma</p>
  <p id="addr">Ship to Koramangala, Bangalore</p>
  <a id="link" href="https://shop.example/delete">Delete account</a>
  <input type="password" name="pw" value="hunter2secret">
</main></body></html>`;

function boot() {
  const dom = new JSDOM(PAGE, { url: 'https://shop.example/orders', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  // jsdom has no layout: give everything a box in the viewport
  const box = { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20, x: 10, y: 10 };
  window.Element.prototype.getBoundingClientRect = () => ({ ...box });
  window.Element.prototype.getClientRects = () => [{ ...box }];
  window.Range.prototype.getClientRects = () => [{ ...box }];
  window.Range.prototype.getBoundingClientRect = () => ({ ...box });
  const attach = window.Element.prototype.attachShadow;
  const shadows = [];
  window.Element.prototype.attachShadow = function (o) { const r = attach.call(this, { ...o, mode: 'open' }); shadows.push(r); return r; };

  const listeners = [];
  const outbox = [];
  window.chrome = {
    runtime: {
      id: 'ext', lastError: null,
      onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} },
      sendMessage(msg, cb) {
        outbox.push(msg);
        if (msg.type === 'CAPTURE_VISIBLE_TAB') cb && cb({ ok: false, error: 'no screenshot in tests' });
        else cb && cb({ ok: true });
      },
    },
  };
  const agentCalls = [];
  window.__privsightAgent = {
    // The name finder (NER): "Priya Sharma" is a name
    async piiTerms() { return { terms: ['Priya Sharma'], types: new Map([['Priya Sharma', 'NAME']]), complete: true }; },
    collectVisibleSegments: () => [window.document.body.textContent],
    setInteractive: (on) => agentCalls.push(['interactive', on]),
    isLocked: () => true,
    hideForCapture() {},
    showAfterCapture() {},
  };
  window.eval(read('content/redactor.js'));
  window.eval(read('shared/placeholders.js'));
  window.eval(read('content/review-mode.js'));

  const send = (message) => new Promise((resolve) => {
    let async = false;
    for (const fn of listeners) if (fn(message, { id: 'ext' }, resolve) === true) async = true;
    if (!async) setTimeout(() => resolve(undefined), 0);
  });
  return { window, send, outbox, agentCalls, shadows };
}

const byLabel = (state, typeLabel) => state.items.filter((i) => i.typeLabel === typeLabel);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRETS = ['priya.sharma@example.com', '9876543210', '4111 1111 1111 1111', 'Priya Sharma', 'hunter2secret'];

test('selective redaction end to end: masks, choices, send, placeholders', async () => {
  const { window, send, outbox, agentCalls, shadows } = boot();

  // 1. Start: everything detected starts masked; locked types can't be unmasked
  const started = await send({ type: 'REVIEW_START' });
  assert.equal(started.ok, true, `REVIEW_START failed: ${started.error}`);
  const st = started.state;
  assert.equal(byLabel(st, 'Email').length, 1, 'one email item for both occurrences');
  assert.equal(byLabel(st, 'Email')[0].count, 2);
  assert.equal(byLabel(st, 'Phone').length, 1);
  assert.equal(byLabel(st, 'Name').length, 1, 'the name from the name finder');
  const card = st.items.find((i) => /Card|Aadhaar/.test(i.typeLabel));
  assert.ok(card && card.locked, 'card number is locked');
  assert.ok(byLabel(st, 'Password')[0]?.locked, 'password field is locked');
  assert.ok(st.items.every((i) => i.state === 'masked'));
  assert.deepEqual(agentCalls[0], ['interactive', true], 'page lock lets clicks through during review');
  assert.ok(shadows.some((s) => s.querySelectorAll('.m').length >= 4), 'red masks drawn on the page');

  // Masked labels only ever leave the page
  await wait(60);
  const wire = JSON.stringify([st, ...outbox]);
  for (const v of SECRETS) assert.ok(!wire.includes(v), `value left the page: ${v}`);

  // 2. Choices: unmask the phone; try to unmask the card (locked)
  const phone = byLabel(st, 'Phone')[0];
  let after = (await send({ type: 'REVIEW_OP', op: 'toggle', id: phone.id })).state;
  assert.equal(after.items.find((i) => i.id === phone.id).state, 'allowed');
  after = (await send({ type: 'REVIEW_OP', op: 'toggle', id: card.id })).state;
  assert.equal(after.items.find((i) => i.id === card.id).state, 'masked', 'locked stays masked');

  // 3. Send to AI: masks removed, page lock restored, choices kept for this URL
  await send({ type: 'REVIEW_COMMIT' });
  assert.deepEqual(agentCalls.at(-1), ['interactive', false], 'page lock back on');
  assert.equal(window.document.getElementById('privsight-review-host'), null, 'masks removed');
  const decisions = window.PrivSightReview.captureOptions();
  assert.ok(decisions, 'choices stored for this URL');
  assert.ok(decisions.allow.includes('9876543210'));
  assert.ok(!decisions.allow.some((v) => v.includes('4111')), 'locked value never allowed');

  // 4. Apply exactly like agent.js capturePage: reviewHooks + redactLiveDOM
  const { DOMRedactor, PrivSightPlaceholders } = window;
  const hooks = PrivSightPlaceholders.reviewHooks(DOMRedactor, decisions, []);
  const redactor = new DOMRedactor();
  const res = hooks.run(() => redactor.redactLiveDOM(window.document.body, { extraTerms: ['Priya Sharma', ...hooks.custom] }));
  const text = window.document.querySelector('main').textContent.replace(/\s+/g, ' ');
  redactor.restoreLiveDOM(res.undoList);
  assert.match(text, /call 9876543210\./, 'unmasked phone sent as it is');
  assert.match(text, /Email \[EMAIL_1\]/);
  assert.match(text, /Again: \[EMAIL_1\]/, 'same value, same placeholder');
  assert.match(text, /Owner: \[NAME_1\]/);
  assert.ok(!text.includes('4111 1111'), 'card masked');
  assert.ok(!text.includes('priya.sharma@example.com') && !text.includes('Priya Sharma'));
  assert.ok(hooks.map.added().some(([t, v]) => t === '[EMAIL_1]' && v === 'priya.sharma@example.com'), 'map kept locally');

  // 5. One-shot review: the runner forgets the choices after the step
  await send({ type: 'REVIEW_FORGET' });
  assert.equal(window.PrivSightReview.captureOptions(), null, 'back to full redaction');
});

test('"Redact this": a selected word is masked as your selection', async () => {
  const { window, send } = boot();
  await send({ type: 'REVIEW_START' });
  const node = window.document.getElementById('addr').firstChild;
  const range = window.document.createRange();
  range.setStart(node, 8);
  range.setEnd(node, 19);   // "Koramangala"
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(range);
  const host = window.document.getElementById('privsight-review-host');
  assert.ok(host);
  // The button lives in the (test-opened) shadow root
  const btn = host.shadowRoot.querySelector('.redact');
  btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const st = (await send({ type: 'REVIEW_OP', op: 'noop' })).state;
  const mine = st.items.find((i) => i.typeLabel === 'Your selection');
  assert.ok(mine, 'custom item added');
  assert.ok(!JSON.stringify(st).includes('Koramangala'), 'label is masked');
  await send({ type: 'REVIEW_COMMIT' });
  assert.deepEqual([...window.PrivSightReview.captureOptions().custom], ['Koramangala']);
});

test('Cancel: masks removed and nothing is kept (full redaction)', async () => {
  const { window, send } = boot();
  await send({ type: 'REVIEW_START' });
  await send({ type: 'REVIEW_CANCEL' });
  assert.equal(window.document.getElementById('privsight-review-host'), null);
  assert.equal(window.PrivSightReview.captureOptions(), null);
});

// ── "Redact this": what is selected is what gets masked when sending ──

async function redactSelection(html, pick) {
  const dom = new JSDOM(`<!doctype html><body><main>${html}</main></body>`, { url: 'https://x.example/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const box = { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 };
  w.Element.prototype.getBoundingClientRect = () => ({ ...box });
  w.Range.prototype.getClientRects = () => [{ ...box }];
  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (o) { return attach.call(this, { ...o, mode: 'open' }); };
  const ls = [];
  w.chrome = { runtime: { id: 'e', lastError: null, onMessage: { addListener: (f) => ls.push(f), removeListener() {} }, sendMessage: (m, cb) => cb && cb({ ok: false }) } };
  w.__privsightAgent = { piiTerms: async () => ({ terms: [], types: new Map(), complete: true }), collectVisibleSegments: () => [],
    setInteractive() {}, isLocked: () => false, hideForCapture() {}, showAfterCapture() {} };
  w.eval(read('content/redactor.js'));
  w.eval(read('shared/placeholders.js'));
  w.eval(read('content/review-mode.js'));
  const send = (m) => new Promise((r) => { let a = false; for (const f of ls) if (f(m, {}, r) === true) a = true; if (!a) setTimeout(() => r(), 0); });
  await send({ type: 'REVIEW_START' });
  const range = w.document.createRange();
  pick(w.document, range);
  w.getSelection().removeAllRanges();
  w.getSelection().addRange(range);
  w.document.getElementById('privsight-review-host').shadowRoot.querySelector('.redact').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  await send({ type: 'REVIEW_COMMIT' });
  const decisions = w.PrivSightReview.captureOptions();
  const hooks = w.PrivSightPlaceholders.reviewHooks(w.DOMRedactor, decisions, []);
  const red = new w.DOMRedactor();
  hooks.run(() => red.redactLiveDOM(w.document.body, { extraTerms: [...hooks.custom] }));
  return { sent: w.document.querySelector('main').textContent.replace(/\s+/g, ' ').trim(), custom: [...decisions.custom] };
}

test('Redact this across a bold word: both parts are masked when sending', async () => {
  const { sent, custom } = await redactSelection('<p id="a">Ship to Koramangala <b id="b">Bangalore</b> now</p>', (d, r) => {
    r.setStart(d.getElementById('a').firstChild, 8);
    r.setEnd(d.getElementById('b').firstChild, 9);
  });
  assert.deepEqual(custom.sort(), ['Bangalore', 'Koramangala']);
  assert.equal(sent, 'Ship to [CUSTOM_1] [CUSTOM_2] now');
});

test('Redact this across a link: masked when sending', async () => {
  const { sent } = await redactSelection('<p id="a">Call Ravi at <a id="l" href="#">Acme Corp</a> today</p>', (d, r) => {
    r.setStart(d.getElementById('a').firstChild, 5);
    r.setEnd(d.getElementById('l').firstChild, 9);
  });
  assert.ok(!/Ravi|Acme|Corp/.test(sent), sent);
});

test('Redact this over a line break keeps its own label', async () => {
  const { sent } = await redactSelection('<p id="a">Ship to Koramangala\n      Bangalore now</p>', (d, r) => {
    r.setStart(d.getElementById('a').firstChild, 8);
    r.setEnd(d.getElementById('a').firstChild, 36);
  });
  assert.equal(sent, 'Ship to [CUSTOM_1] now');
});

test('Redact this on part of a word masks the whole word', async () => {
  const { sent, custom } = await redactSelection('<p id="a">Ship to Koramangala now</p>', (d, r) => {
    r.setStart(d.getElementById('a').firstChild, 10);   // "ramang"
    r.setEnd(d.getElementById('a').firstChild, 16);
  });
  assert.deepEqual(custom, ['Koramangala']);
  assert.equal(sent, 'Ship to [CUSTOM_1] now');
});
