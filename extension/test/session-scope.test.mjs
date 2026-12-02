/**
 * background/session-scope.js: which PrivSight session a tab belongs to
 * (one per tab group), and background/tab-capture.js: a screenshot is only
 * taken of the asking tab while it is the visible one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Scope = require(path.join(ROOT, 'background/session-scope.js'));
const { captureSenderTab } = require(path.join(ROOT, 'background/tab-capture.js'));

test('a grouped tab belongs to its group; others get a session of their own', () => {
  assert.equal(Scope.scopeOf({ id: 5, groupId: 12 }), 'g:12');
  assert.equal(Scope.scopeOf({ id: 5, groupId: -1 }), 't:5');          // TAB_GROUP_ID_NONE
  assert.equal(Scope.scopeOf({ id: 5 }), 't:5');
  assert.equal(Scope.scopeOf(null), null);
  assert.equal(Scope.scopeOf({ groupId: 3 }), null);
  assert.equal(Scope.groupOf('g:12'), 12);
  assert.equal(Scope.groupOf('t:5'), null);
  assert.equal(Scope.tabOf('t:5'), 5);
  assert.equal(Scope.tabOf('g:12'), null);
  assert.equal(Scope.inGroup({ id: 1, groupId: 0 }), true, 'group id 0 is a real group');
});

test('pinned tabs and popup windows cannot be grouped', () => {
  assert.equal(Scope.groupable({ id: 1, pinned: false }, 'normal'), true);
  assert.equal(Scope.groupable({ id: 1, pinned: true }, 'normal'), false);
  assert.equal(Scope.groupable({ id: 1, pinned: false }, 'popup'), false);
  assert.equal(Scope.groupable({ id: 1 }), true);
});

function fakeChrome(activeTabId) {
  const calls = { captured: 0 };
  return {
    calls,
    tabs: {
      query(q, cb) { cb(q.active ? [{ id: activeTabId, windowId: q.windowId }] : []); },
      captureVisibleTab(windowId, opts, cb) { calls.captured += 1; cb('data:image/png;base64,AAA'); },
    },
  };
}

test('screenshot: the agent tab is captured only while it is in front', async () => {
  const agentTab = { id: 7, windowId: 1 };
  const front = fakeChrome(7);
  assert.deepEqual(await captureSenderTab(front, { tab: agentTab }), { ok: true, dataUrl: 'data:image/png;base64,AAA' });
  assert.equal(front.calls.captured, 1);

  // The user switched to their own tab in the same window: never capture it
  const behind = fakeChrome(99);
  assert.deepEqual(await captureSenderTab(behind, { tab: agentTab }), { ok: false, error: 'tab_not_visible' });
  assert.equal(behind.calls.captured, 0);

  assert.equal((await captureSenderTab(front, {})).error, 'no_tab');
});
