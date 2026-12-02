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

function setup({ planReplies = [], turnReplies = [] } = {}) {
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
        if (cb) setTimeout(() => cb(reply), 0);
      },
      update: async () => ({}),
      create: async () => ({}),
    },
    tabGroups: {
      onRemoved: ev.groupsRemoved,
      async update(id, props) { Object.assign(groups.get(id), props); return groups.get(id); },
      async get(id) { if (!groups.has(id)) throw new Error('No group'); return groups.get(id); },
    },
    windows: { get: async () => ({ type: 'normal' }), update: async () => ({}), onRemoved: event() },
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
