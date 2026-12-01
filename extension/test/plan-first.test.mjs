/**
 * Planning-only first call (sidepanel/session.js postTaskPlan): the first
 * message carries the prompt and the bare domain only. No snapshot, elements,
 * title, URL path or query. The page follows with the next step.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function client(replies) {
  const sent = [];
  const queue = [...replies];
  class FakeWebSocket {
    constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0); }
    send(body) {
      sent.push(body);
      const req = JSON.parse(body);
      const action = queue.shift() || { type: 'scroll', direction: 'down', reason: 'x' };
      setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ session_id: req.session_id, status: 'running', action, seq: req.seq }) }), 0);
    }
    close() {}
  }
  FakeWebSocket.OPEN = 1;
  const sandbox = { WebSocket: FakeWebSocket, console: { log() {}, warn() {}, error() {}, debug() {} }, setTimeout, clearTimeout, Date, JSON, Promise, Math, URL,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } }, runtime: {} } };
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(path.join(ROOT, 'sidepanel/session.js'), 'utf8'), sandbox);
  return { api: sandbox.AgentBackendClient, sent };
}

test('first call: prompt + bare domain only; page goes with the next step', async () => {
  const { api, sent } = client([{ type: 'observe_page', reason: 'Looking at the page' }, { type: 'click', target_id: 1, reason: 'go' }]);
  const plan = await api.postTaskPlan({
    sessionId: 's1', task: 'find running shoes',
    domain: 'https://www.shop.example/orders/123?email=priya%40example.com#top',
    memories: ['preference: prefers Nike'], calendarConnected: false, clientNow: '2026-12-02T14:03:00+05:30', timeZone: 'Asia/Kolkata',
  });
  assert.equal(plan.type, 'OBSERVE');

  const first = JSON.parse(sent[0]);
  assert.equal(first.type, 'start');
  assert.equal(first.task, 'find running shoes');
  assert.equal(first.domain, 'www.shop.example');
  assert.equal(first.snapshot, undefined, 'no page in the planning call');
  assert.ok(!sent[0].includes('orders') && !sent[0].includes('email') && !sent[0].includes('priya'), 'no path / query / values');
  assert.deepEqual(Object.keys(first).sort(), ['client_now', 'domain', 'memories', 'session_id', 'task', 'time_zone', 'type'].concat(first.seq != null ? ['seq'] : []).sort());

  // Then the page, as a normal step
  const act = await api.postTurn({ sessionId: 's1', taskGoal: 'find running shoes', step: 1, page: { url: 'https://www.shop.example/', title: 'Shop' },
    sanitizedDom: [{ mark_id: 1, tag: 'button', text: 'Search' }] });
  assert.equal(act.type, 'CLICK');
  const second = JSON.parse(sent[1]);
  assert.equal(second.type, 'step');
  assert.ok(second.snapshot && second.snapshot.elements.length === 1);
});

test('non-web pages send no domain at all', async () => {
  const { api, sent } = client([{ type: 'observe_page', reason: 'x' }]);
  await api.postTaskPlan({ sessionId: 's2', task: 't', domain: 'chrome://newtab/' });
  assert.equal(JSON.parse(sent[0]).domain, undefined);
});

test('ask_user: question maps to ASK_USER; the typed answer goes back as user_reply', async () => {
  const { api, sent } = client([{ type: 'observe_page', reason: 'x' }, { type: 'ask_user', question: 'M or L?', reason: 'size' }, { type: 'click', target_id: 1, reason: 'go' }]);
  await api.postTaskPlan({ sessionId: 's3', task: 'buy the shirt', domain: 'https://shop.example/' });
  const ask = await api.postTurn({ sessionId: 's3', taskGoal: 'buy the shirt', step: 1, page: { url: 'https://shop.example/' }, sanitizedDom: [] });
  assert.equal(ask.type, 'ASK_USER');
  assert.equal(ask.text, 'M or L?');
  await api.postTurn({ sessionId: 's3', taskGoal: 'buy the shirt', step: 2, page: { url: 'https://shop.example/' }, sanitizedDom: [], userReply: 'L please' });
  assert.equal(JSON.parse(sent[2]).user_reply, 'L please');
  assert.equal(JSON.parse(sent[1]).user_reply, undefined);
});
