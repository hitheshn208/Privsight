/**
 * content/island.js: the working robot shows a rotating "thinking" word above
 * it (no "n/m" progress text), and while a task is only thinking (planning, or
 * a chat reply such as "Hii") the chat stays open instead of shrinking.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = readFileSync(path.join(ROOT, 'content/island.js'), 'utf8');
const WORDS = ['Pondering', 'Clustering', 'Mulling', 'Scheming', 'Brewing', 'Untangling', 'Deciphering', 'Sleuthing',
  'Noodling', 'Percolating', 'Orchestrating', 'Calibrating', 'Synthesizing', 'Hatching', 'Conjuring', 'Tinkering',
  'Wrangling', 'Simmering', 'Distilling', 'Ruminating', 'Charting', 'Weaving', 'Crunching', 'Scouting', 'Masking'];

function boot() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://shop.example/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  const shadows = [];
  const attach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (opts) { const r = attach.call(this, { ...opts, mode: 'open' }); shadows.push(r); return r; };
  const listeners = [];
  window.chrome = {
    runtime: {
      id: 'ext', lastError: null,
      getURL: (p) => `chrome-extension://ext/${p}`,
      sendMessage: (msg, cb) => { if (typeof cb === 'function') cb({ ok: true, visible: false, state: null }); },
      onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} },
    },
    storage: { local: { get: (k, cb) => cb({}), set() {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  window.eval(SRC);
  const root = shadows[0];
  const push = (state) => listeners.forEach((fn) => fn({ type: 'ISLAND_STATE', visible: true, state }, {}, () => {}));
  const island = () => root.querySelector('.island');
  return { window, root, push, island };
}

const base = { messages: [{ role: 'user', text: 'find shoes' }], ask: null, status: 'Step 2: reading the page',
  plan: [{ id: 1, goal: 'Search', status: 'done' }, { id: 2, goal: 'Read results', status: 'active' }, { id: 3, goal: 'Compare', status: 'pending' }] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('working: a thinking word above the robot, no "n/m" under it', async () => {
  const { root, push, island, window } = boot();
  push({ ...base, phase: 'working' });
  assert.match(island().className, /mode-bubble/);
  const word = root.querySelector('.b-word');
  assert.ok(word, 'word element exists');
  assert.ok(WORDS.some((w) => word.textContent === `${w}…`), `"${word.textContent}" is one of the words`);
  assert.equal(root.querySelector('.b-prog'), null, 'no progress counter element');
  assert.ok(!/\d+\/\d+/.test(root.querySelector('.bubble').textContent), 'no n/m text in the bubble');
  // Progress still on hover / for screen readers
  assert.match(root.querySelector('.bubble').getAttribute('aria-label'), /1\/3/);
  window.close();
});

test('the word changes over time and stops when the robot goes away', async () => {
  const { root, push, window } = boot();
  push({ ...base, phase: 'working' });
  const seen = new Set([root.querySelector('.b-word').textContent]);
  await wait(2600);
  seen.add(root.querySelector('.b-word').textContent);
  assert.ok(seen.size >= 2, 'a new word after the interval');
  push({ ...base, phase: 'done' });
  assert.equal(root.querySelector('.b-word').textContent, '', 'no word outside the bubble');
  window.close();
});

test('thinking (planning / chat reply) keeps the chat open', () => {
  const { root, push, island, window } = boot();
  push({ ...base, plan: null, phase: 'thinking' });
  assert.match(island().className, /mode-dock/);
  assert.equal(root.querySelector('.d-status b').textContent, 'Thinking');
  assert.equal(root.querySelector('.d-working').hidden, false, 'working row with Stop is shown');
  assert.match(root.querySelector('.d-working span').textContent, /Thinking/);
  assert.equal(root.querySelector('.float-btn').hidden, true, 'nothing to shrink to yet');
  window.close();
});

test('the answer to a chat message is shown in the open chat', () => {
  const { root, push, island, window } = boot();
  push({ ...base, plan: null, phase: 'thinking' });
  push({ ...base, plan: null, phase: 'done', messages: [...base.messages, { role: 'agent', text: 'Hi! What can I do?', kind: 'answer' }] });
  assert.match(island().className, /mode-dock/);
  assert.match(root.querySelector('.d-msgs').textContent, /Hi! What can I do\?/);
  window.close();
});
