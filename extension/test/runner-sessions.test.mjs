/**
 * background/agent-runner.js against a fake browser (tabs, tab groups,
 * messages) and a scripted backend:
 *   - opening PrivSight puts the tab in a "PrivSight" group; only that group's
 *     tabs get the island; tabs dragged in / out join / leave the session
 *   - a chat reply ("Hii") never locks or scans the page and keeps the chat open
 *   - real browser work switches to 'working' and only then locks + scans
 *   - closing the group ends its session
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

function event() {
  const fns = [];
  return { addListener: (fn) => fns.push(fn), removeListener() {}, fire: (...a) => fns.map((fn) => fn(...a)) };
}

function area() {
  const data = {};
  return {
    data,
    get(keys, cb) {
      const out = {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
        for (const [k, d] of Object.entries(keys)) out[k] = k in data ? structuredClone(data[k]) : d;
      } else {
        for (const k of [].concat(keys ?? Object.keys(data))) if (k in data) out[k] = structuredClone(data[k]);
      }
      if (cb) { cb(out); return undefined; }
      return Promise.resolve(out);
    },
    set(items, cb) { Object.assign(data, structuredClone(items)); if (cb) cb(); return Promise.resolve(); },
    remove(keys, cb) { for (const k of [].concat(keys)) delete data[k]; if (cb) cb(); return Promise.resolve(); },
  };
}

function setup({ planReplies = [], turnReplies = [], tabReply = null } = {}) {
  const tabs = new Map([
    [1, { id: 1, windowId: 10, groupId: -1, url: 'https://shop.example/', status: 'complete', active: true, pinned: false }],
    [2, { id: 2, windowId: 10, groupId: -1, url: 'https://news.example/', status: 'complete', active: false, pinned: false }],
  ]);
  const groups = new Map();
  let nextGroup = 100;
  const sent = [];   // [tabId, message]
  const ev = {
    tabsRemoved: event(), tabsActivated: event(), tabsUpdated: event(), groupsRemoved: event(),
    runtimeMessage: event(), storageChanged: event(),
  };
  const chrome = {
    runtime: {
      id: 'ext', lastError: null,
      getURL: (p) => `chrome-extension://ext/${p}`,
      onMessage: ev.runtimeMessage,
      getPlatformInfo: () => Promise.resolve({}),
      sendMessage: () => Promise.resolve(),
    },
    storage: { session: area(), local: area(), onChanged: ev.storageChanged },
    tabs: {
      onRemoved: ev.tabsRemoved, onActivated: ev.tabsActivated, onUpdated: ev.tabsUpdated,
      async get(id, cb) { const t = tabs.get(id) ? { ...tabs.get(id) } : undefined; if (cb) { cb(t); return undefined; } if (!t) throw new Error('No tab'); return t; },
      async query(q, cb) {
        let list = [...tabs.values()];
        if (q.groupId != null) list = list.filter((t) => t.groupId === q.groupId);
        if (q.windowId != null) list = list.filter((t) => t.windowId === q.windowId);
        if (q.active) list = list.filter((t) => t.active);
        list = list.map((t) => ({ ...t }));
        if (cb) { cb(list); return undefined; }
        return list;
      },
      async group({ tabIds, groupId }) {
        const id = groupId ?? nextGroup++;
        if (!groups.has(id)) groups.set(id, { id, title: '', color: 'grey' });
        for (const t of tabIds) tabs.get(t).groupId = id;
        return id;
      },
      sendMessage(tabId, message, cb) {
        sent.push([tabId, message]);
        let reply = { ok: true };
        if (message.type === 'CAPTURE_STATE') reply = { ok: true, data: { sanitized_dom: [], url: tabs.get(tabId)?.url, title: 'T', stats: {} } };
        if (tabReply) reply = tabReply(tabId, message) ?? reply;
        if (cb) setTimeout(() => cb(reply), 0);
      },
      async update(id, props) {
        if (props?.active) {
          for (const t of tabs.values()) if (t.windowId === tabs.get(id).windowId) t.active = t.id === id;
          sent.push([id, { type: '__ACTIVATED' }]);   // recorded in order with the messages
        }
        return { ...tabs.get(id) };
      },
      create: async () => ({}),
    },
    tabGroups: {
      onRemoved: ev.groupsRemoved,
      async update(id, props) { Object.assign(groups.get(id), props); return groups.get(id); },
      async get(id) { if (!groups.has(id)) throw new Error('No group'); return groups.get(id); },
    },
    windows: { get: async () => ({ type: 'normal' }), update: async (id, props) => { sent.push([null, { type: '__WINDOW', id, props }]); return {}; }, onRemoved: event() },
    scripting: { executeScript: async () => [] },
    alarms: { create() {}, clear() {}, onAlarm: event() },
  };

  const plans = [...planReplies];
  const turns = [...turnReplies];
  const backend = {
    calls: [],
    onExchange: null,
    resetRequestTimer() {},
    async postTaskPlan(args) { backend.calls.push(['plan', args]); return plans.shift(); },
    async postTurn(args) { backend.calls.push(['turn', args]); return turns.shift() || { type: 'DONE', is_complete: true, text: 'done' }; },
    async deleteSession() { return {}; },
    compressScreenshot: async () => '',
  };
  const unref = (t) => { t?.unref?.(); return t; };
  const sandbox = {
    chrome, AgentBackendClient: backend, applySessionMessage() {},
    console: { log() {}, warn() {}, error() {}, debug() {} },
    setTimeout: (fn, ms) => unref(setTimeout(fn, ms)), clearTimeout,
    setInterval: (fn, ms) => unref(setInterval(fn, ms)), clearInterval,
    performance, crypto: globalThis.crypto, URL, URLSearchParams, Intl, Date, JSON, Math, Promise, structuredClone,
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('shared/placeholders.js'), sandbox);
  vm.runInContext(read('background/session-scope.js'), sandbox);
  vm.runInContext(read('background/agent-runner.js'), sandbox);

  /** A message from the island in `tabId` (as runtime.onMessage would deliver it). */
  const island = (tabId, message) => new Promise((resolve) => {
    const tab = { ...tabs.get(tabId) };
    ev.runtimeMessage.fire(message, { id: 'ext', tab, url: tab.url }, resolve);
  });
  const statesTo = (tabId) => sent.filter(([t, m]) => t === tabId && m.type === 'ISLAND_STATE').map(([, m]) => m);
  const lastState = (tabId) => statesTo(tabId).at(-1);
  const typesTo = (tabId) => sent.filter(([t]) => t === tabId).map(([, m]) => m.type);
  return { R: sandbox.PrivSightRunner, chrome, tabs, groups, sent, ev, backend, island, statesTo, lastState, typesTo };
}

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('opening PrivSight groups the tab; only that group gets the island', async () => {
  const b = setup();
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  await flush();
  const groupId = b.tabs.get(1).groupId;
  assert.ok(groupId >= 100, 'tab 1 is in a new group');
  assert.deepEqual({ ...b.groups.get(groupId) }, { id: groupId, title: 'PrivSight', color: 'purple', collapsed: false });
  assert.equal(b.lastState(1).visible, true);
  assert.equal(b.statesTo(2).length, 0, 'the other tab is not told anything');

  // The other tab's island asks: no session there
  const hello = await b.island(2, { type: 'ISLAND_HELLO' });
  assert.equal(hello.visible, false);
});

test('tabs dragged into the group join the session; dragged out, the island goes', async () => {
  const b = setup();
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  const groupId = b.tabs.get(1).groupId;

  b.tabs.get(2).groupId = groupId;
  b.ev.tabsUpdated.fire(2, { groupId }, { ...b.tabs.get(2) });
  await flush();
  assert.equal(b.lastState(2).visible, true, 'joined');
  assert.equal((await b.island(2, { type: 'ISLAND_HELLO' })).visible, true);

  b.tabs.get(2).groupId = -1;
  b.ev.tabsUpdated.fire(2, { groupId: -1 }, { ...b.tabs.get(2) });
  await flush();
  assert.equal(b.lastState(2).visible, false, 'left');
  assert.equal(b.lastState(2).state.messages.length, 0, 'no chat content sent to a tab outside the group');
});

test('"Hii": answered in the open chat; the page is never locked or scanned', async () => {
  const b = setup({ planReplies: [{ type: 'DONE', is_complete: true, text: 'Hi! What can I do for you?', summary: 'Hi!' }] });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'Hii' });
  await flush(80);
  const phases = b.statesTo(1).map((m) => m.state.phase);
  assert.ok(phases.includes('thinking'), 'thinking while planning');
  assert.ok(!phases.includes('working'), 'never shrinks to the working robot');
  assert.equal(phases.at(-1), 'done');
  const last = b.lastState(1).state.messages.at(-1);
  assert.equal(last.text, 'Hi! What can I do for you?');
  assert.equal(last.kind, 'answer');
  const types = b.typesTo(1);
  assert.ok(!types.includes('START_AGENT'), 'page not locked');
  assert.ok(!types.includes('CAPTURE_STATE'), 'page not scanned');
  assert.equal(b.backend.calls.filter(([k]) => k === 'turn').length, 0, 'no page step sent');
  assert.equal(b.backend.calls[0][1].domain, 'https://shop.example/');
});

test('browser work: plan first, then lock + scan, in the working robot', async () => {
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'Looking at the page' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Found it' }],
  });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find running shoes' });
  await flush(150);
  const phases = b.statesTo(1).map((m) => m.state.phase);
  assert.ok(phases.indexOf('thinking') < phases.indexOf('working'), 'thinking first, then working');
  const types = b.typesTo(1);
  const firstLock = types.indexOf('START_AGENT');
  assert.ok(firstLock >= 0 && types.indexOf('CAPTURE_STATE') > firstLock, 'locked, then scanned');
  const calls = b.backend.calls.map(([k]) => k);
  assert.deepEqual(calls, ['plan', 'turn'], 'plan (no page), then one page step');
  assert.equal(b.backend.calls[1][1].step, 1);
  assert.equal(b.lastState(1).state.messages.at(-1).text, 'Found it');
});

test('a second tab outside the group starts its own session; busy while a task runs', async () => {
  const b = setup({ planReplies: [new Promise(() => {})] });   // first task never finishes planning
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'long task' });
  await flush();
  await b.R.toggleIsland({ ...b.tabs.get(2) });
  await flush();
  assert.notEqual(b.tabs.get(2).groupId, b.tabs.get(1).groupId, 'its own group');
  await b.island(2, { type: 'ISLAND_SUBMIT', prompt: 'hello there' });
  await flush();
  const msgs = b.lastState(2).state.messages;
  assert.match(msgs.at(-1).text, /busy with a task in another PrivSight group/);
  assert.equal(b.lastState(1).state.messages.some((m) => m.text === 'hello there'), false, 'chats stay separate');
});

test('closing the group ends its session', async () => {
  const b = setup();
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  const groupId = b.tabs.get(1).groupId;
  b.groups.delete(groupId);
  b.tabs.get(1).groupId = -1;
  b.ev.groupsRemoved.fire({ id: groupId });
  await flush();
  const hello = await b.island(1, { type: 'ISLAND_HELLO' });
  assert.equal(hello.visible, false, 'no session any more');
  const stored = b.chrome.storage.session.data.privsightIsland;
  assert.equal(stored.sessions.some((s) => s.scope === `g:${groupId}`), false);
});

// ── Review before sending: Alt+R and the review button ──────────────

test('Alt+R in a tab without a session: opens PrivSight there with review armed', async () => {
  const b = setup();
  await b.R.armReview({ ...b.tabs.get(1) });
  await flush();
  assert.ok(b.tabs.get(1).groupId >= 100, 'the tab got its PrivSight group');
  const st = b.lastState(1);
  assert.equal(st.visible, true, 'island shown where Alt+R was pressed');
  assert.equal(st.state.reviewArmed, true);
  assert.match(st.state.messages.at(-1).text, /Review is on for the first step/);
  assert.equal(b.statesTo(2).length, 0, 'nothing in the other tab');
});

test('Alt+R without a tab uses the tab in front', async () => {
  const b = setup();
  await b.R.armReview();
  await flush();
  assert.equal(b.lastState(1).state.reviewArmed, true, 'tab 1 is the active one');
});

test('the review button arms review in its own session, not in another group', async () => {
  const b = setup();
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  await b.R.toggleIsland({ ...b.tabs.get(2) });
  await b.island(2, { type: 'ISLAND_REVIEW_ARM' });
  await flush();
  assert.equal(b.lastState(2).state.reviewArmed, true);
  assert.equal(b.lastState(1).state.reviewArmed, false, 'the first group is untouched');
});

test('armed review survives a chat-only reply and is used by the next page step', async () => {
  const b = setup({
    planReplies: [
      { type: 'DONE', is_complete: true, text: 'Hi!' },
      { type: 'OBSERVE', reasoning: 'look' },
    ],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
  });
  await b.R.armReview({ ...b.tabs.get(1) });
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'Hii' });
  await flush(80);
  assert.equal(b.lastState(1).state.reviewArmed, true, 'still armed: no page was sent');
  assert.ok(!b.typesTo(1).includes('REVIEW_START'));

  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(700);
  const types = b.typesTo(1);
  assert.ok(types.includes('REVIEW_START'), 'review ran before the first page was sent');
  assert.ok(types.indexOf('REVIEW_START') < types.indexOf('CAPTURE_STATE'));
  assert.equal(b.lastState(1).state.reviewArmed, false, 'used up');
});

test('Alt+R in another group while a task runs: told it is busy, the task is not armed', async () => {
  const b = setup({ planReplies: [new Promise(() => {})] });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'long task' });
  await flush();
  await b.R.armReview({ ...b.tabs.get(2) });
  await flush();
  assert.match(b.lastState(2).state.messages.at(-1).text, /busy with a task in another PrivSight group/);
  assert.equal(b.lastState(1).state.reviewArmed, false);
});

test('review brings the agent tab to the front first (you were on another tab)', async () => {
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
  });
  await b.R.armReview({ ...b.tabs.get(1) });
  // The user switches to tab 2 (outside the group) before the task reaches the page
  b.tabs.get(1).active = false;
  b.tabs.get(2).active = true;
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(700);
  const types = b.typesTo(1);
  assert.ok(types.includes('__ACTIVATED'), 'agent tab activated');
  assert.ok(types.indexOf('__ACTIVATED') < types.indexOf('REVIEW_START'), 'before the masks / screenshot');
  assert.equal(b.tabs.get(1).active, true);
  assert.ok(b.sent.some(([, m]) => m.type === '__WINDOW' && m.props.focused === true), 'its window focused');
});

test('no tab switching when review is not involved', async () => {
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
  });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  b.tabs.get(1).active = false;
  b.tabs.get(2).active = true;
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(200);
  assert.ok(!b.typesTo(1).includes('__ACTIVATED'), 'you stay on your own tab');
  assert.equal(b.tabs.get(2).active, true);
});

test('Alt+R review, full runner flow: masks, toggle, Send to AI, capture with choices, forget', async () => {
  const review = { items: [{ id: 'r1', type: 'PHONE', typeLabel: 'Phone', label: '9•••0', state: 'masked', locked: false, count: 1 }],
    masked: 1, allowed: 0, checking: false };
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
    tabReply: (tabId, m) => {
      if (m.type === 'REVIEW_START') return { ok: true, state: review };
      if (m.type === 'REVIEW_OP') return { ok: true, state: { ...review, items: [{ ...review.items[0], state: 'allowed' }], masked: 0, allowed: 1 } };
      if (m.type === 'CAPTURE_STATE') {
        // agent.js returns the placeholder pairs made with the user's choices
        return { ok: true, data: { sanitized_dom: [], url: 'https://shop.example/', title: 'T', stats: {}, placeholders: [['[EMAIL_1]', 'a@b.com']] } };
      }
      return null;
    },
  });
  await b.R.armReview({ ...b.tabs.get(1) });
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(500);
  // Review is open: the island gets the review panel (masked labels only)
  const inReview = b.lastState(1).state;
  assert.equal(inReview.phase, 'review');
  assert.equal(inReview.review.items[0].label, '9•••0');
  assert.ok(!b.typesTo(1).includes('CAPTURE_STATE'), 'nothing captured or sent while reviewing');

  await b.island(1, { type: 'ISLAND_REVIEW', op: 'toggle', id: 'r1' });
  await flush();
  assert.equal(b.lastState(1).state.review.items[0].state, 'allowed', 'toggle from the island reaches the page');

  await b.island(1, { type: 'ISLAND_REVIEW', op: 'send' });
  await flush(300);
  const types = b.typesTo(1);
  const commit = types.indexOf('REVIEW_COMMIT');
  const capture = types.indexOf('CAPTURE_STATE');
  assert.ok(commit >= 0 && capture > commit, 'committed, then captured');
  const cap = b.sent.find(([, m]) => m.type === 'CAPTURE_STATE')[1];
  assert.equal(cap.review, true, 'capture uses the review choices');
  assert.ok(Array.isArray(cap.seed));
  assert.ok(types.lastIndexOf('REVIEW_FORGET') > capture, 'one-shot: choices forgotten after the step');
  const turn = b.backend.calls.find(([k]) => k === 'turn')[1];
  assert.equal(turn.reviewOutcome, 'reviewed', 'the agent is told the user reviewed');
  assert.ok(!JSON.stringify(b.backend.calls).includes('a@b.com'), 'placeholder values never reach the backend');
  assert.equal(b.lastState(1).state.messages.at(-1).text, 'Done');
});

test('Alt+R review, Cancel: full redaction for that step', async () => {
  const review = { items: [{ id: 'r1', type: 'EMAIL', typeLabel: 'Email', label: 'p•••@e•••.com', state: 'masked', locked: false, count: 1 }],
    masked: 1, allowed: 0, checking: false };
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
    tabReply: (tabId, m) => (m.type === 'REVIEW_START' ? { ok: true, state: review } : null),
  });
  await b.R.armReview({ ...b.tabs.get(1) });
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(500);
  await b.island(1, { type: 'ISLAND_REVIEW', op: 'cancel' });
  await flush(300);
  const cap = b.sent.find(([, m]) => m.type === 'CAPTURE_STATE')[1];
  assert.ok(!cap.review, 'no review options: default full redaction');
  assert.ok(b.typesTo(1).includes('REVIEW_CANCEL'));
});

// ── Dashboard: "Always review before sending" ──────────────────────

const fromDashboard = (b, message) => new Promise((resolve) => {
  b.ev.runtimeMessage.fire(message, { id: 'ext', url: 'chrome-extension://ext/dashboard/dashboard.html' }, resolve);
});

test('dashboard "Always review before sending": every page step is reviewed', async () => {
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [
      { type: 'SCROLL', direction: 'down', reasoning: 'more' },
      { type: 'DONE', is_complete: true, text: 'Done' },
    ],
    // Nothing personal on these pages: review checks, then goes straight through
    tabReply: (tabId, m) => (m.type === 'REVIEW_START' ? { ok: true, state: { items: [], checking: false } } : null),
  });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  const resp = await fromDashboard(b, { type: 'ISLAND_REVIEW_ALWAYS', on: true });
  assert.equal(resp.ok, true);
  assert.equal(b.chrome.storage.local.data['privsight-review-always'], true, 'saved');
  await flush();
  assert.equal(b.lastState(1).state.reviewAlways, true, 'the state says so (dashboard switch)');

  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(1500);
  const types = b.typesTo(1).filter((t) => t === 'REVIEW_START' || t === 'CAPTURE_STATE');
  assert.deepEqual(types, ['REVIEW_START', 'CAPTURE_STATE', 'REVIEW_START', 'CAPTURE_STATE'], 'review before each capture');
  assert.equal(b.lastState(1).state.messages.at(-1).text, 'Done');
});

test('switched off (default): no review on normal steps', async () => {
  const b = setup({
    planReplies: [{ type: 'OBSERVE', reasoning: 'look' }],
    turnReplies: [{ type: 'DONE', is_complete: true, text: 'Done' }],
  });
  await b.R.toggleIsland({ ...b.tabs.get(1) });
  await flush();
  assert.equal(b.lastState(1).state.reviewAlways, false);
  await b.island(1, { type: 'ISLAND_SUBMIT', prompt: 'find my order' });
  await flush(300);
  assert.ok(!b.typesTo(1).includes('REVIEW_START'));
  await fromDashboard(b, { type: 'ISLAND_REVIEW_ALWAYS', on: false });
  assert.equal(b.chrome.storage.local.data['privsight-review-always'], false);
});
