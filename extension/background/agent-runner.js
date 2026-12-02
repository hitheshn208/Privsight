/**
 * PrivSight — Agent runner (background/agent-runner.js)
 *
 * Runs the agent loop in the background service worker (it used to live in
 * the side panel) and drives the floating "island" UI on the page
 * (content/island.js):
 *
 *   island (page)  --ISLAND_SUBMIT / STOP / ASK / CLOSE / NEW / OPEN-->  runner
 *   runner         --ISLAND_STATE { visible, state }------------------->  island
 *
 * The loop itself (capture -> backend -> execute, human-input pauses,
 * screenshot / page-text requests, local trace + history) is the same as the
 * side panel's. The island's state is kept in chrome.storage.session so the
 * island looks the same after every page navigation.
 *
 * Loaded with importScripts() from service-worker.js, after
 * shared/trace-store.js and sidepanel/session.js (AgentBackendClient).
 */
/* global AgentBackendClient, PrivSightTrace, PrivSightMemory, PrivSightPlaceholders, applySessionMessage */
(function (global) {
  'use strict';

  const ISLAND_KEY = 'privsightIsland';
  const MAX_SAFETY_TURNS = 40;   // the backend enforces the real step budget
  const MAX_MESSAGES = 30;
  const CONTENT_FILES = [
    'content/html2canvas.min.js',
    'content/redactor.js',
    'content/ort.wasm.min.js',
    'content/faceRedaction.js',
    'content/qrMask.js',
    'content/pii-config.js',
    'content/credential-autofill.js',
    'content/pii-guard.js',
    'shared/placeholders.js',
    'content/review-mode.js',
    'content/agent.js',
    'shared/markdown.js',
    'content/island.js',
    'content/credential-save.js',
  ];

  // ── Island UI state ─────────────────────────────────────────
  // phase: 'idle' | 'thinking' | 'working' | 'ask' | 'review' | 'done'
  //   thinking = a task started but no browser work yet (chat stays open)
  // shown: the island is on in this session's tabs until the user hides it
  // plan: the backend's live todo list; pendingUpdate: a typed goal change is on its way
  // review: the review panel while phase === 'review' (masked labels only, never values)
  //
  // Sessions: one per Chrome tab group (background/session-scope.js). Every tab
  // in the group shares the chat, plan and review state; tabs outside any
  // PrivSight group show no island. Tabs that can't be grouped (pinned, popup
  // windows) get a session of their own ("t:<tabId>"). `ui` is the session
  // being worked on: the running task's, else the one last used. Only one task
  // runs at a time.
  const Scope = global.PrivSightScope;
  const newSessionState = (scope, windowId) => ({
    scope: scope || null, groupId: Scope.groupOf(scope), windowId: windowId == null ? null : windowId,
    shown: false, tabId: null, phase: 'idle', messages: [], ask: null, status: '', plan: null, pendingUpdate: false,
    review: null, reviewArmed: false,
  });
  const sessions = new Map();   // scope -> state
  let ui = newSessionState(null);
  // Settings shared by every session
  const shared = { memory: null, reviewSites: [], reviewAlways: false };
  // What a tab outside every session is told (it shows nothing)
  const EMPTY = newSessionState(null);

  /** The session a tab belongs to, or null (a tab outside every PrivSight group). */
  function sessionOf(tab) {
    const scope = Scope.scopeOf(tab);
    return scope ? sessions.get(scope) || null : null;
  }

  function addSession(scope, windowId) {
    let st = sessions.get(scope);
    if (!st) {
      // The very first session adopts the initial state (so nothing is lost)
      if (ui.scope == null && !sessions.size) Object.assign(ui, { scope, groupId: Scope.groupOf(scope), windowId });
      st = ui.scope === scope ? ui : newSessionState(scope, windowId);
      sessions.set(scope, st);
    }
    return st;
  }

  /** Group closed (or the single tab of a "t:" session): its task stops, its state goes. */
  function endSession(scope) {
    const st = sessions.get(scope);
    if (!st) return;
    if (run && st === ui) stopAgent().catch(() => {});
    sessions.delete(scope);
    if (st === ui && !run) ui = sessions.values().next().value || newSessionState(null);
    persist();
  }

  chrome.tabGroups?.onRemoved?.addListener((group) => uiReady.then(() => endSession(`g:${group.id}`)));
  chrome.tabs.onRemoved.addListener((tabId) => uiReady.then(() => endSession(`t:${tabId}`)));

  /** Opening PrivSight in a tab: its group's session, or a new "PrivSight" group around it. */
  async function sessionForOpening(tab) {
    const existing = sessionOf(tab);
    if (existing) return existing;
    // In a group of the user's own: that group becomes the session (not renamed, not moved)
    if (Scope.inGroup(tab)) return addSession(Scope.scopeOf(tab), tab.windowId);
    let win = null;
    try { win = await chrome.windows.get(tab.windowId); } catch (_) {}
    if (chrome.tabs.group && Scope.groupable(tab, win?.type)) {
      try {
        const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
        await chrome.tabGroups?.update(groupId, { title: 'PrivSight', color: 'purple', collapsed: false });
        return addSession(`g:${groupId}`, tab.windowId);
      } catch (err) {
        console.warn('[PrivSight Runner] Could not create a tab group, using this tab only:', err?.message || err);
      }
    }
    return addSession(`t:${tab.id}`, tab.windowId);
  }
  let run = null;        // the active task, see startAgent()
  let keepAlive = null;

  const uiReady = chrome.storage.session.get(ISLAND_KEY)
    .then(async (stored) => {
      const saved = stored && stored[ISLAND_KEY];
      // v3: { sessions: [state, ...], current } (older per-window states are dropped)
      if (saved && Array.isArray(saved.sessions)) {
        saved.sessions.forEach((st) => {
          if (st && st.scope) sessions.set(st.scope, { ...newSessionState(st.scope, st.windowId), ...st });
        });
        ui = sessions.get(saved.current) || sessions.values().next().value || ui;
      }
      // Groups closed while the worker slept: forget their sessions
      for (const st of [...sessions.values()]) {
        const groupId = Scope.groupOf(st.scope);
        const tabId = Scope.tabOf(st.scope);
        const alive = groupId != null
          ? await chrome.tabGroups.get(groupId).then(() => true, () => false)
          : tabId != null ? await chrome.tabs.get(tabId).then(() => true, () => false) : false;
        if (!alive) {
          sessions.delete(st.scope);
          if (st === ui) ui = sessions.values().next().value || newSessionState(null);
        }
      }
      for (const st of sessions.values()) {
        if (!run && (st.phase === 'working' || st.phase === 'thinking' || st.phase === 'ask')) {
          // The worker restarted in the middle of a task, so that task is gone.
          const tabId = st.tabId;
          st.phase = 'done';
          st.ask = null;
          ui = st;
          addMessage('agent', 'PrivSight was restarted in the middle of the task, so it stopped. Please try again.', 'error');
          if (tabId) unlockTab(tabId);
          applySessionMessage({ type: 'SESSION_END' });
        }
      }
    })
    .catch(() => {});
  uiReady.then(() => refreshMemoryUi()).catch(() => {});

  function snapshot(st = ui) {
    return {
      phase: st.phase, messages: st.messages, ask: st.ask, status: st.status, stats: st.stats || null,
      plan: st.plan || null, pendingUpdate: Boolean(st.pendingUpdate), memory: shared.memory || null,
      review: st.phase === 'review' ? st.review : null, reviewArmed: Boolean(st.reviewArmed), reviewSites: shared.reviewSites || [],
      reviewAlways: Boolean(shared.reviewAlways),
      // a task is running in another session (this one can't start one)
      busyElsewhere: Boolean(run) && st !== ui,
    };
  }

  /** The panel shows in a window when it was turned on there, or while that window runs the task. */
  function isVisible(st = ui) {
    return st.shown || (Boolean(run) && st === ui);
  }

  function persist() {
    chrome.storage.session.set({ [ISLAND_KEY]: { sessions: [...sessions.values()], current: ui.scope } }).catch(() => {});
  }

  /** Sends to a tab's content scripts; resolves the reply, or null on error / timeout. */
  function sendToTab(tabId, message, timeoutMs = 1500) {
    return new Promise((resolve) => {
      if (tabId == null) { resolve(null); return; }
      const timer = setTimeout(() => resolve(null), timeoutMs);
      try {
        chrome.tabs.sendMessage(tabId, message, (reply) => {
          clearTimeout(timer);
          resolve(chrome.runtime.lastError ? null : reply);
        });
      } catch (_) {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  /** The tabs of a session: its group's tabs, or its single tab. */
  async function sessionTabs(st) {
    const groupId = Scope.groupOf(st.scope);
    const tabId = Scope.tabOf(st.scope);
    try {
      if (groupId != null) return await chrome.tabs.query({ groupId });
      if (tabId != null) return [await chrome.tabs.get(tabId)];
    } catch (_) {}
    return [];
  }

  /** Saves the state and pushes one session's panel state to that session's tabs only. */
  function publish(st = ui) {
    persist();
    if (!st.scope) return;
    const message = { type: 'ISLAND_STATE', visible: isVisible(st), state: snapshot(st) };
    sessionTabs(st).then((tabs) => tabs.forEach((tab) => sendToTab(tab.id, message)));
  }

  /** Shared settings changed (memory, review sites): refresh every session's panel. */
  function publishAll() {
    const all = new Set([ui, ...sessions.values()]);
    all.forEach((st) => publish(st));
  }

  /** Makes sure a tab has the island script (tabs opened before the extension loaded don't). */
  async function ensureIsland(tab) {
    if (!tab?.id || isRestrictedUrl(tab.url) || !/^(?:https?|file):/.test(tab.url || '')) return false;
    const pong = await sendToTab(tab.id, { type: 'ISLAND_PING' }, 600);
    if (pong?.ok) return true;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['shared/markdown.js', 'content/island.js'] });
      return true;
    } catch (err) {
      console.warn('[PrivSight Runner] Could not show the island on this page:', err?.message || err);
      return false;
    }
  }

  function addMessage(role, text, kind) {
    ui.messages = [...ui.messages, { role, text: String(text || ''), kind: kind || null, ts: Date.now() }].slice(-MAX_MESSAGES);
    publish();
  }

  function setStatus(label) {
    if (ui.status === label) return;
    ui.status = label;
    publish();
  }

  function showAsk(ask) {
    ui.phase = 'ask';
    ui.ask = { waiting: false, retry: false, ...ask };
    publish();
  }

  // ── Showing / hiding the island ─────────────────────────────
  /**
   * Extension icon: opens PrivSight in this tab's session (a new "PrivSight" tab
   * group around the tab if it has none), or hides it there. The island of the
   * session running a task stays on.
   */
  async function toggleIsland(tab) {
    await uiReady;
    if (!tab?.id) return;
    const known = sessionOf(tab);
    const st = known || await sessionForOpening(tab);
    if (!run) ui = st;
    if (known && st.shown && !(run && st === ui)) {
      st.shown = false;
      publish(st);
      return;
    }
    st.shown = true;
    await ensureIsland(tab);
    publish(st);
    sendToTab(tab.id, { type: 'ISLAND_FOCUS' });
  }

  // Switching to a tab of a session (e.g. one open before the extension loaded): add the island
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    uiReady.then(async () => {
      const tab = await tabGet(tabId);
      const st = tab && sessionOf(tab);
      if (!st || !isVisible(st)) return;
      if (await ensureIsland(tab)) {
        sendToTab(tabId, { type: 'ISLAND_STATE', visible: true, state: snapshot(st) });
      }
    });
  });

  // A tab dragged into a session's group joins it; dragged out, its island goes
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!('groupId' in changeInfo)) return;
    uiReady.then(async () => {
      const st = sessionOf(tab);
      if (st && isVisible(st)) {
        if (await ensureIsland(tab)) sendToTab(tabId, { type: 'ISLAND_STATE', visible: true, state: snapshot(st) });
      } else {
        sendToTab(tabId, { type: 'ISLAND_STATE', visible: false, state: snapshot(EMPTY) });
      }
    });
  });

  // ── Messages from the island ────────────────────────────────
  function handleIslandMessage(message, sender, sendResponse) {
    const type = message && message.type;
    if (typeof type !== 'string' || !type.startsWith('ISLAND_')) return false;
    if (sender.id !== chrome.runtime.id) return false;
    const tab = sender.tab || null;
    // PrivSight's own pages (the dashboard) look at the current task's window
    const ownPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));

    uiReady.then(async () => {
      const st = ownPage || !tab ? ui : sessionOf(tab);
      if (!st) {
        // A tab outside every PrivSight group: no island here
        if (type === 'ISLAND_HELLO') sendResponse({ ok: true, visible: false, state: snapshot(EMPTY) });
        else sendResponse({ ok: false, noSession: true });
        return;
      }
      if (!run && st !== ui) ui = st;   // idle: this session becomes the one being worked on
      const elsewhere = st !== ui;      // a task is running in another session
      if (elsewhere) {
        switch (type) {
          case 'ISLAND_HELLO':
            sendResponse({ ok: true, visible: isVisible(st), state: snapshot(st) });
            return;
          case 'ISLAND_SUBMIT':
          case 'ISLAND_UPDATE': {
            const text = String(message.prompt || '').trim();
            if (text) {
              st.messages = [...st.messages, { role: 'user', text, kind: null, ts: Date.now() },
                { role: 'agent', text: 'PrivSight is busy with a task in another PrivSight group. Wait for it to finish, or stop it there, then try again.', kind: 'stopped', ts: Date.now() }].slice(-MAX_MESSAGES);
              publish(st);
            }
            sendResponse({ ok: true });
            return;
          }
          case 'ISLAND_REVIEW_ARM':
            await armReview(tab);   // says the other group is busy, in this island
            sendResponse({ ok: true });
            return;
          case 'ISLAND_NEW':
            Object.assign(st, { messages: [], phase: 'idle', ask: null, stats: null, plan: null, pendingUpdate: false });
            publish(st);
            sendResponse({ ok: true });
            return;
          case 'ISLAND_CLOSE':
            st.shown = false;
            publish(st);
            sendResponse({ ok: true });
            return;
          case 'ISLAND_OPEN':
            openPage(message.target, tab);
            sendResponse({ ok: true });
            return;
          case 'ISLAND_MEMORY':
            await handleMemoryMessage(message);
            sendResponse({ ok: true });
            return;
          default:
            // Stop / ask / review belong to the window running the task
            sendResponse({ ok: false, busyElsewhere: true });
            return;
        }
      }
      switch (type) {
        case 'ISLAND_HELLO':
          sendResponse({ ok: true, visible: (Boolean(tab) || ownPage) && isVisible(), state: snapshot() });
          return;
        case 'ISLAND_SUBMIT':
        case 'ISLAND_UPDATE': {
          const text = String(message.prompt || '').trim();
          // The agent asked a question in the chat (ask_user): this is the answer
          if (run && run.replyResolver && type === 'ISLAND_SUBMIT') {
            if (text) run.replyResolver(text);
          // Typing while a task runs changes its goal instead of starting a new one
          } else if (run) queueTaskUpdate(text);
          else if (type === 'ISLAND_SUBMIT') startAgent(text, tab);
          sendResponse({ ok: true });
          return;
        }
        case 'ISLAND_MEMORY':
          await handleMemoryMessage(message);
          sendResponse({ ok: true });
          return;
        case 'ISLAND_REVIEW':
          await handleReviewOp(String(message.op || ''), message.id);
          sendResponse({ ok: true });
          return;
        case 'ISLAND_REVIEW_ARM':
          await armReview(tab);
          sendResponse({ ok: true });
          return;
        case 'ISLAND_REVIEW_ALWAYS':
          await setReviewAlways(Boolean(message.on));
          sendResponse({ ok: true });
          return;
        case 'ISLAND_REVIEW_SITE':
          await setReviewSite(String(message.host || ''), Boolean(message.on));
          sendResponse({ ok: true });
          return;
        case 'ISLAND_STOP':
          await stopAgent();
          sendResponse({ ok: true });
          return;
        case 'ISLAND_ASK':
          answerAsk(message.answer);
          sendResponse({ ok: true });
          return;
        case 'ISLAND_NEW':
          if (!run) {
            ui.messages = [];
            ui.phase = 'idle';
            ui.ask = null;
            ui.stats = null;
            ui.plan = null;
            ui.pendingUpdate = false;
            publish();
          }
          sendResponse({ ok: true });
          return;
        case 'ISLAND_CLOSE':
          if (!run) {
            ui.shown = false;
            publish();
          }
          sendResponse({ ok: true });
          return;
        case 'ISLAND_OPEN':
          openPage(message.target, tab);
          sendResponse({ ok: true });
          return;
        default:
          sendResponse({ ok: false });
      }
    });
    return true;
  }

  chrome.runtime.onMessage.addListener(handleIslandMessage);

  // ── Mid-task goal change ────────────────────────────────────
  function queueTaskUpdate(text) {
    if (!text || !run) return;
    if (!AgentBackendClient.queueTaskUpdate(text)) return;
    ui.pendingUpdate = true;
    addMessage('user', text);
    setStatus('Updating the plan with your change');
  }

  /** Every backend reply carries the todo list; keep the island in sync. */
  function applyTurnResponse(resp) {
    if (!resp) return resp;
    let changed = false;
    if (Array.isArray(resp.plan)) { ui.plan = resp.plan; changed = true; }
    if (ui.pendingUpdate && !AgentBackendClient.hasPendingTaskUpdate()) { ui.pendingUpdate = false; changed = true; }
    if (changed) publish();
    return resp;
  }

  // ── Cross-task memory (island "Memory" section) ─────────────
  const memoryStore = typeof PrivSightMemory !== 'undefined' ? PrivSightMemory : null;

  async function refreshMemoryUi() {
    if (!memoryStore) return;
    const [items, on] = await Promise.all([memoryStore.list(), memoryStore.isEnabled()]);
    shared.memory = { on, items: items.slice(-20).reverse().map((e) => ({ id: e.id, kind: e.kind, text: e.text })) };
    publishAll();
  }

  async function handleMemoryMessage(message) {
    if (!memoryStore) return;
    if (message.op === 'remove' && message.id) await memoryStore.remove(String(message.id));
    if (message.op === 'clear') await memoryStore.clear();
    if (message.op === 'toggle') await memoryStore.setEnabled(Boolean(message.on));
    await refreshMemoryUi();
  }

  /**
   * Everything outside the chat lives in the dashboard (dashboard/dashboard.html):
   * #overview, #tasks, #logins (saved logins), #memory. An open dashboard tab is reused.
   */
  async function openPage(target, tab) {
    const section = target === 'profile' ? 'logins' : ['tasks', 'logins', 'google', 'memory', 'overview'].includes(target) ? target : 'tasks';
    // Saved logins: highlight the site the island was opened on
    let query = '';
    if (section === 'logins') {
      try {
        const url = new URL(tab?.url || '');
        if (/^https?:$/.test(url.protocol)) query = `?site=${encodeURIComponent(url.origin)}`;
      } catch (_) {}
    }
    const base = chrome.runtime.getURL('dashboard/dashboard.html');
    const url = `${base}${query}#${section}`;
    try {
      const existing = (await chrome.tabs.query({})).find((t) => typeof t.url === 'string' && t.url.startsWith(base));
      if (existing) {
        await chrome.tabs.update(existing.id, { url, active: true });
        if (existing.windowId != null) chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
        return;
      }
    } catch (_) {}
    chrome.tabs.create({ url });
  }

  // ══════════════════════════════════════════════════════════════
  // TABS & CONTENT SCRIPT MESSAGING
  // ══════════════════════════════════════════════════════════════
  function tabGet(tabId) {
    return new Promise((resolve) => {
      if (tabId == null) { resolve(null); return; }
      chrome.tabs.get(tabId, (tab) => resolve(!chrome.runtime.lastError && tab ? tab : null));
    });
  }

  function isRestrictedUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return (
      url.startsWith('chrome://') ||
      url.startsWith('brave://') ||
      url.startsWith('edge://') ||
      url.startsWith('https://chrome.google.com/webstore') ||
      url.startsWith('https://chromewebstore.google.com') ||
      (url.startsWith('about:') && url !== 'about:blank') ||
      url.startsWith('chrome-extension://')
    );
  }

  function isNavigationOrBfcacheError(err) {
    const msg = typeof err === 'string' ? err : (err?.message || '');
    return (
      msg.includes('back/forward cache') ||
      msg.includes('message channel is closed') ||
      // Chrome's wording when the page unloads before the content script replies:
      // "...but the message channel closed before a response was received"
      msg.includes('message channel closed') ||
      msg.includes('Receiving end does not exist') ||
      msg.includes('Frame was removed') ||
      msg.includes('context invalidated')
    );
  }

  function waitForTabReady(tabId, timeoutMs = 12000) {
    return new Promise((resolve) => {
      let resolved = false;
      let timer = null;

      function finish() {
        if (!resolved) {
          resolved = true;
          chrome.tabs.onUpdated.removeListener(onUpdated);
          if (timer) clearTimeout(timer);
          resolve();
        }
      }

      function onUpdated(updatedTabId, changeInfo) {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
          setTimeout(finish, 400);
        }
      }

      chrome.tabs.onUpdated.addListener(onUpdated);
      timer = setTimeout(finish, timeoutMs);

      chrome.tabs.get(tabId, (t) => {
        if (chrome.runtime.lastError || !t) {
          finish();
          return;
        }
        if (t.status === 'complete') finish();
      });
    });
  }

  /** Waits for a triggered navigation to complete (loading -> complete). */
  function waitForNavigation(tabId, triggerNavFn, timeoutMs = 15000) {
    // eslint-disable-next-line no-async-promise-executor
    return new Promise(async (resolve) => {
      let resolved = false;
      let timer = null;
      let sawLoading = false;

      function finish() {
        if (!resolved) {
          resolved = true;
          chrome.tabs.onUpdated.removeListener(onUpdated);
          if (timer) clearTimeout(timer);
          resolve();
        }
      }

      function onUpdated(updatedTabId, changeInfo) {
        if (updatedTabId === tabId) {
          if (changeInfo.status === 'loading') {
            sawLoading = true;
          } else if (changeInfo.status === 'complete') {
            setTimeout(finish, 500);
          }
        }
      }

      chrome.tabs.onUpdated.addListener(onUpdated);
      timer = setTimeout(finish, timeoutMs);

      if (typeof triggerNavFn === 'function') {
        try {
          await triggerNavFn();
        } catch (err) {
          console.warn('[PrivSight Runner] Error during navigation trigger:', err);
        }
      }

      // Navigation that never fires 'loading' (bfcache, history boundary)
      setTimeout(() => {
        if (!sawLoading && !resolved) {
          chrome.tabs.get(tabId, (t) => {
            if (chrome.runtime.lastError || !t || t.status === 'complete') {
              finish();
            }
          });
        }
      }, 1500);
    });
  }

  /** Asks the content script for the sanitized DOM + redacted screenshot. */
  async function captureTabState(r, retries = 2, opts = null) {
    const tab = await tabGet(r.tabId);
    if (!tab?.id || isRestrictedUrl(tab.url)) {
      throw new Error('PrivSight cannot inspect internal browser pages (' + (tab?.url || 'unknown') + '). Please switch to a regular web page.');
    }

    await waitForTabReady(tab.id);
    // Stopped while the page was loading: don't scan (a scan puts the page lock back)
    if (r.aborted) throw new Error('Task stopped');

    return new Promise((resolve, reject) => {
      function attempt(attemptsLeft) {
        chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_STATE', ...(opts || {}) }, (resp) => {
          if (chrome.runtime.lastError) {
            const errMsg = chrome.runtime.lastError.message || '';
            if (isNavigationOrBfcacheError(errMsg) && attemptsLeft > 0) {
              // The page navigated mid-capture: wait for the new page to
              // finish loading (not just a fixed delay), then capture it.
              setTimeout(() => {
                waitForTabReady(tab.id).catch(() => {}).then(() => attempt(attemptsLeft - 1));
              }, 600);
              return;
            }
            reject(new Error('Content script communication error: ' + errMsg));
          } else if (!resp?.ok) {
            reject(new Error(resp?.error || 'Failed to capture page state'));
          } else {
            resolve(resp.data);
          }
        });
      }
      attempt(retries);
    });
  }

  /** Asks the content script to execute CLICK / TYPE / SCROLL. */
  async function executeTabAction(r, action) {
    if (r.aborted) return { ok: false, aborted: true };
    const tab = await tabGet(r.tabId);
    if (!tab?.id) {
      throw new Error('No browser tab found for action execution.');
    }

    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tab.id, { type: 'EXECUTE_ACTION', action }, async (resp) => {
        if (chrome.runtime.lastError) {
          const errMsg = chrome.runtime.lastError.message || '';
          if (errMsg.includes('Receiving end does not exist')) {
            // The message never reached a page: the tab reloaded or navigated
            // before the action ran, so nothing was done. Let the agent decide again.
            await waitForTabReady(tab.id);
            await lockPage(r);
            resolve({ ok: true, stale: true, reason: 'the page was reloading' });
            return;
          }
          if (isNavigationOrBfcacheError(errMsg)) {
            await waitForTabReady(tab.id);
            await lockPage(r);
            resolve({ ok: true, navigated: true });
            return;
          }
          reject(new Error('Action execution failed: ' + errMsg));
        } else if (!resp?.ok) {
          reject(new Error(resp?.error || 'Action execution returned false'));
        } else {
          resolve(resp.result);
        }
      });
    });
  }

  /** Toggles the page overlay's interactive mode for human input steps. */
  async function setUserInteractiveMode(r, enabled) {
    await sendToTab(r.tabId, { type: enabled ? 'PAUSE_USER_MODE' : 'RESUME_AGENT_MODE' }, 3000);
  }

  function waitForHumanFormSubmission(r, tabId) {
    return new Promise((resolve) => {
      const finish = (result) => {
        chrome.runtime.onMessage.removeListener(onMessage);
        chrome.tabs.onRemoved.removeListener(onTabRemoved);
        if (r.userResumeResolver === finish) r.userResumeResolver = null;
        resolve(result);
      };
      const onMessage = (message, sender) => {
        if (message?.type === 'PRIVSIGHT_HUMAN_FORM_SUBMITTED' && sender.tab?.id === tabId) finish('submitted');
      };
      const onTabRemoved = (removedTabId) => {
        if (removedTabId === tabId) finish('stop');
      };
      r.userResumeResolver = finish;
      chrome.runtime.onMessage.addListener(onMessage);
      chrome.tabs.onRemoved.addListener(onTabRemoved);
    });
  }

  /**
   * After a form submit, give the page a moment to start leaving (up to 4 s),
   * so the next capture shows the page that comes after the form, not the form.
   * Same-page (SPA) submits just time out and carry on.
   */
  async function waitForSubmitNavigation(tabId, urlBefore) {
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      const tab = await tabGet(tabId);
      if (!tab || tab.status === 'loading' || (tab.url && tab.url !== urlBefore)) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  async function pauseForHumanInput(r, instruction) {
    const tabId = r.tabId;
    // A form on the WEBSITE (login, OTP, payment). Chat questions use ask_user / askInChat.
    const title = '✍️ Fill this in on the website';
    const urlBefore = (await tabGet(tabId))?.url || '';
    let result;

    setStatus('Waiting for you to fill in the page');
    await setUserInteractiveMode(r, true);

    const resultPromise = waitForHumanFormSubmission(r, tabId);
    // Watch for the submit immediately; the user may submit without pressing OK.
    sendToTab(tabId, { type: 'ARM_HUMAN_SUBMIT' });
    if (!r.aborted) showAsk({ mode: 'input', title, text: instruction });

    result = await resultPromise;
    if (run === r && !r.aborted) {
      ui.phase = 'working';
      ui.ask = null;
      publish();
    }

    if (result === 'submitted') {
      await waitForSubmitNavigation(tabId, urlBefore);
      await waitForTabReady(tabId).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Same-document (SPA) submits keep the old overlay in interactive mode
      await setUserInteractiveMode(r, false);
      await lockPage(r);
    }
    return result;
  }

  /** Island button presses while a human-input prompt is shown. */
  function answerAsk(answer) {
    const r = run;
    if (!r || ui.phase !== 'ask' || !ui.ask) return;
    if (ui.ask.kind === 'review') {
      if (r.reviewAskResolver) r.reviewAskResolver(answer === 'yes' || answer === 'ok');
      return;
    }
    if (ui.ask.kind === 'question') {
      // Only Stop is a button; the answer comes from the chat box (ISLAND_SUBMIT)
      if (answer === 'stop' && r.replyResolver) r.replyResolver(null);
      return;
    }
    if (ui.ask.kind === 'google' || ui.ask.kind === 'calendar') {
      if (r.googleAskResolver) r.googleAskResolver(answer === 'yes');
      return;
    }
    if (answer === 'stop') {
      if (r.userResumeResolver) r.userResumeResolver('stop');
      return;
    }
    if (answer === 'ok' && r.userResumeResolver && !ui.ask.waiting) {
      ui.ask = { ...ui.ask, waiting: true, retry: false };
      publish();
      chrome.tabs.sendMessage(r.tabId, { type: 'ARM_HUMAN_SUBMIT' }, (response) => {
        if (chrome.runtime.lastError || !response?.ok) {
          if (run === r && ui.ask) {
            ui.ask = {
              ...ui.ask,
              waiting: false,
              retry: true,
              text: 'PrivSight could not detect the page form. Reload the page and try again, or stop this task.',
            };
            publish();
          }
        }
      });
    }
  }

  // ══════════════════════════════════════════════════════════════
  // PAGE LOCK (Aurora overlay)
  // ══════════════════════════════════════════════════════════════
  function unlockTab(tabId) {
    return sendToTab(tabId, { type: 'STOP_AGENT', immediate: true });
  }

  async function lockPage(r) {
    // A stopped task must never lock a page again (e.g. one that finished loading after Stop)
    if (r.aborted) return;
    const tab = await tabGet(r.tabId);
    if (!tab?.id || isRestrictedUrl(tab.url) || r.aborted) return;

    const response = await sendToTab(tab.id, { type: 'START_AGENT' }, 3000);
    if (!response?.ok && !r.aborted) {
      // Tab opened before the extension loaded: inject the content scripts first
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });
      } catch (err) {
        console.warn('[PrivSight Runner] Script injection failed:', err?.message || err);
      }
      if (!r.aborted) await sendToTab(tab.id, { type: 'START_AGENT' }, 3000);
    }
    if (r.aborted) {
      // Stopped while the lock was on its way: take it back off
      await unlockTab(tab.id);
      return;
    }
    applySessionMessage({ type: 'AGENT_WORKING', tabId: tab.id });
  }

  async function unlockPage(r) {
    applySessionMessage({ type: 'AGENT_IDLE' });
    await unlockTab(r.tabId);
    // Multi-tab tasks: the other agent tabs stay open for the user, unlocked
    const others = [r.startTabId, ...Object.values(r.tabs || {})].filter((id) => id != null && id !== r.tabId);
    await Promise.all([...new Set(others)].map((id) => unlockTab(id)));
  }

  // ══════════════════════════════════════════════════════════════
  // NAVIGATION ACTIONS
  // ══════════════════════════════════════════════════════════════
  async function executeNewTabAction(r, action) {
    const oldTabId = r.tabId;
    if (oldTabId) await unlockTab(oldTabId);

    let targetUrl = action?.url ? String(action.url).trim() : '';
    if (!targetUrl) {
      targetUrl = 'about:blank';
    } else if (!/^[a-zA-Z]+:\/\//.test(targetUrl) && !targetUrl.startsWith('about:')) {
      targetUrl = 'https://' + targetUrl;
    }

    const newTab = await chrome.tabs.create({ url: targetUrl, active: true });
    if (!newTab?.id) throw new Error('Failed to create new browser tab.');

    // The agent continues in the new tab, inside the session's tab group
    r.tabId = newTab.id;
    ui.tabId = newTab.id;
    if (action?.tab) {
      // Multi-tab task: remember which label this tab carries
      r.tabs[action.tab] = newTab.id;
      r.activeTab = action.tab;
    }
    await groupAgentTabs(r, newTab.id);
    publish();

    await waitForTabReady(newTab.id);
    applySessionMessage({ type: 'AGENT_WORKING', tabId: newTab.id });
    applySessionMessage({ type: 'SESSION_UPDATE', data: { tabId: newTab.id } });
    await lockPage(r);
    return { ok: true, navigated: true, tabId: newTab.id, actionType: 'NEW_TAB' };
  }

  /** Tabs the agent opens join the session's group (so they share its island and chat). */
  async function groupAgentTabs(r, tabId) {
    try {
      if (r.groupId != null) {
        await chrome.tabs.group({ groupId: r.groupId, tabIds: [tabId] });
        return;
      }
      // Session without a group (pinned / popup tab): group the agent's tabs now
      const ids = [...new Set([r.startTabId, ...Object.values(r.tabs), tabId].filter((id) => id != null))];
      const groupId = await chrome.tabs.group({ tabIds: ids });
      if (chrome.tabGroups) await chrome.tabGroups.update(groupId, { title: 'PrivSight', color: 'purple', collapsed: false });
      r.groupId = groupId;
    } catch (err) {
      console.warn('[PrivSight Runner] Could not group agent tabs:', err?.message || err);
    }
  }

  async function executeSwitchTabAction(r, action) {
    const label = action?.tab ? String(action.tab) : '';
    const targetId = label === 'main' ? r.startTabId : r.tabs[label];
    const target = targetId != null ? await tabGet(targetId) : null;
    // Whatever happens, report the requested label so the plan moves on
    r.activeTab = label || r.activeTab;
    if (!target?.id) {
      // The user closed that tab: keep working in the current one
      addMessage('agent', `The ${label} tab was closed, so I'll continue in this tab.`, 'error');
      delete r.tabs[label];
      return { ok: false, tabId: r.tabId, actionType: 'SWITCH_TAB' };
    }
    if (r.tabId && r.tabId !== target.id) await unlockTab(r.tabId);
    await chrome.tabs.update(target.id, { active: true });
    r.tabId = target.id;
    ui.tabId = target.id;
    publish();
    await waitForTabReady(target.id);
    applySessionMessage({ type: 'AGENT_WORKING', tabId: target.id });
    applySessionMessage({ type: 'SESSION_UPDATE', data: { tabId: target.id } });
    await lockPage(r);
    return { ok: true, navigated: true, tabId: target.id, actionType: 'SWITCH_TAB' };
  }

  async function executeHistoryAction(r, direction) {
    const tab = await tabGet(r.tabId);
    if (!tab?.id) throw new Error(`No browser tab found for ${direction}.`);
    await waitForNavigation(tab.id, () => new Promise((resolve) => {
      const go = direction === 'GO_BACK' ? chrome.tabs.goBack : chrome.tabs.goForward;
      go(tab.id, () => {
        if (chrome.runtime.lastError) console.warn(`[PrivSight Runner] ${direction} notice:`, chrome.runtime.lastError.message);
        resolve();
      });
    }));
    await lockPage(r);
    return { ok: true, navigated: true, tabId: tab.id, actionType: direction };
  }

  async function executeNavigateAction(r, action) {
    const tab = await tabGet(r.tabId);
    if (!tab?.id) throw new Error('No browser tab found for NAVIGATE.');

    let targetUrl = action?.url ? String(action.url).trim() : '';
    if (!targetUrl) throw new Error('NAVIGATE requires a url.');
    if (!/^[a-zA-Z]+:\/\//.test(targetUrl)) targetUrl = 'https://' + targetUrl;

    await waitForNavigation(tab.id, () => new Promise((resolve) => {
      chrome.tabs.update(tab.id, { url: targetUrl }, () => {
        if (chrome.runtime.lastError) console.warn('[PrivSight Runner] tabs.update notice:', chrome.runtime.lastError.message);
        resolve();
      });
    }));

    await waitForTabReady(tab.id);
    await lockPage(r);
    return { ok: true, navigated: true, tabId: tab.id, actionType: 'NAVIGATE' };
  }

  /** The page's redacted visible text (READ_PAGE). */
  async function readTabText(r, maxChars = 6000, review = null) {
    const resp = await sendToTab(r.tabId, { type: 'READ_PAGE', maxChars, ...(review || {}) }, 20000);
    if (!resp?.ok) {
      console.warn('[PrivSight Runner] READ_PAGE failed:', resp?.error || 'no response');
      return '';
    }
    takePlaceholders(r, resp);
    return resp.text || '';
  }

  // ══════════════════════════════════════════════════════════════
  // REVIEW MODE (opt-in selective redaction)
  // ══════════════════════════════════════════════════════════════
  // Default: every step is fully redacted. Review runs only when the user
  // armed it (button / Alt+R), the site is on the "always review" list (once
  // per URL, choices reused on that URL), or the agent asked and the user
  // said yes. Real values never come here except as placeholder pairs, which
  // stay in r.placeholders (memory only) to fill in the agent's actions.
  const REVIEW_SITES_KEY = 'privsight-review-sites';
  // "Armed" lives in the session (st.reviewArmed): it applies to the next step
  // that sends a page, in that session's task. A task that never sends a page
  // (a chat reply such as "Hii") leaves it armed for the next one.

  // Dashboard switch: review EVERY step that sends the page (all sites)
  const REVIEW_ALWAYS_KEY = 'privsight-review-always';

  chrome.storage.local.get([REVIEW_SITES_KEY, REVIEW_ALWAYS_KEY]).then((stored) => {
    shared.reviewSites = Array.isArray(stored?.[REVIEW_SITES_KEY]) ? stored[REVIEW_SITES_KEY] : [];
    shared.reviewAlways = stored?.[REVIEW_ALWAYS_KEY] === true;
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[REVIEW_SITES_KEY]) {
      shared.reviewSites = Array.isArray(changes[REVIEW_SITES_KEY].newValue) ? changes[REVIEW_SITES_KEY].newValue : [];
      publishAll();
    }
    if (changes[REVIEW_ALWAYS_KEY]) {
      shared.reviewAlways = changes[REVIEW_ALWAYS_KEY].newValue === true;
      publishAll();
    }
  });

  async function setReviewAlways(on) {
    shared.reviewAlways = Boolean(on);
    await chrome.storage.local.set({ [REVIEW_ALWAYS_KEY]: shared.reviewAlways }).catch(() => {});
    if (shared.reviewAlways) warmPiiEngine();
    publishAll();
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
  }

  function isReviewSite(url) {
    const host = hostOf(url);
    return Boolean(host) && (shared.reviewSites || []).includes(host);
  }

  async function setReviewSite(host, on) {
    const clean = host.replace(/^www\./, '').toLowerCase();
    if (!clean) return;
    const sites = new Set(shared.reviewSites || []);
    if (on) sites.add(clean); else sites.delete(clean);
    shared.reviewSites = [...sites];
    await chrome.storage.local.set({ [REVIEW_SITES_KEY]: shared.reviewSites }).catch(() => {});
    publish();
  }

  /** Loads the name finder early so review doesn't have to wait for it. */
  function warmPiiEngine() {
    try {
      if (typeof warmUpPiiEngine === 'function') warmUpPiiEngine();
    } catch (_) { /* rules-only until it loads */ }
  }

  /** The tab in front of the focused window (Alt+R without a tab). */
  async function frontTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * "Review before sending" button / Alt+R: review the next step that sends a
   * page, in the session of the tab it was pressed in. That tab gets a
   * PrivSight group (and the island) if it has none yet.
   */
  async function armReview(tab) {
    await uiReady;
    const where = tab?.id != null ? tab : await frontTab();
    let st = ui;
    if (where && !isRestrictedUrl(where.url) && /^(?:https?|file):/.test(where.url || '')) {
      st = sessionOf(where) || await sessionForOpening(where);
    }
    if (!st.scope) return;   // e.g. Alt+R on a browser page: nowhere to show it
    if (run && st !== ui) {
      // A task is running in another PrivSight group: arming applies to that task's group
      st.shown = true;
      st.messages = [...st.messages, { role: 'agent', text: 'PrivSight is busy with a task in another PrivSight group. Use review there, or wait for it to finish.', kind: 'stopped', ts: Date.now() }].slice(-MAX_MESSAGES);
      if (where) await ensureIsland(where);
      publish(st);
      return;
    }
    if (!run) ui = st;
    warmPiiEngine();
    if (run) run.reviewArmed = true;
    ui.reviewArmed = true;
    ui.shown = true;
    if (where) await ensureIsland(where);
    addMessage('agent', run
      ? 'Review is on for the next step: you will choose what the AI may see before anything is sent.'
      : 'Review is on for the first step of your next task.', 'stopped');
  }

  /** Placeholder pairs from a capture / page read: kept in memory, removed from the object. */
  function takePlaceholders(r, obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj.placeholders)) {
      obj.placeholders.forEach(([token, value]) => { if (token && value) r.placeholders.set(token, value); });
    }
    delete obj.placeholders;
    return obj;
  }

  function reviewRequest(r) {
    return { review: true, seed: Array.from(r.placeholders.entries()) };
  }

  /** A copy of the action with [TYPE_N] tokens swapped for the real values (never the original). */
  function withRealValues(r, action) {
    if (!r.placeholders.size || typeof PrivSightPlaceholders === 'undefined') return action;
    const fill = (v) => PrivSightPlaceholders.fillPlaceholders(v, r.placeholders);
    return { ...action, text: fill(action.text), url: fill(action.url), option: fill(action.option) };
  }

  function clearReviewMemory(r) {
    if (!r) return;
    r.placeholders.clear();
    const tabIds = new Set([r.tabId, r.startTabId, ...Object.values(r.tabs || {})].filter((id) => id != null));
    tabIds.forEach((id) => sendToTab(id, { type: 'REVIEW_FORGET', all: true }, 800));
  }

  // A closed agent tab ends what its placeholders referred to
  chrome.tabs.onRemoved.addListener((tabId) => {
    const r = run;
    if (!r) return;
    if (tabId === r.tabId || tabId === r.startTabId || Object.values(r.tabs || {}).includes(tabId)) r.placeholders.clear();
  });

  // Live review state from the page (masked labels only)
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== 'REVIEW_STATE' || sender.id !== chrome.runtime.id) return false;
    if (run && sender.tab?.id === run.tabId && ui.phase === 'review' && message.state) {
      ui.review = { ...message.state, reason: ui.review?.reason || null };
      publish();
    }
    return false;
  });

  async function handleReviewOp(op, id) {
    const r = run;
    if (!r || ui.phase !== 'review') return;
    if (op === 'send' || op === 'cancel') {
      if (r.reviewResolver) r.reviewResolver(op);
      return;
    }
    const resp = await sendToTab(r.tabId, { type: 'REVIEW_OP', op, id: id != null ? String(id) : null }, 3000);
    if (resp?.state && ui.phase === 'review') {
      ui.review = { ...resp.state, reason: ui.review?.reason || null };
      publish();
    }
  }

  /** Shows masks on the page and waits for Send / Cancel. Returns 'send' or 'cancel'. */
  /**
   * Review needs the user on the agent's page: they choose on it, and faces /
   * QR codes can only be found in a screenshot of the tab that is in front
   * (background/tab-capture.js). Brings that tab (and its window) forward.
   */
  async function bringToFront(tabId) {
    const tab = await tabGet(tabId);
    if (!tab?.id) return;
    try {
      if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_) { /* tab closed meanwhile */ }
    // Let the switch paint before the page takes its screenshot
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  async function runReview(r, reason = null) {
    await waitForTabReady(r.tabId).catch(() => {});
    if (r.aborted) return 'cancel';
    await bringToFront(r.tabId);
    if (r.aborted) return 'cancel';
    setStatus('Finding personal data to review');
    const res = await sendToTab(r.tabId, { type: 'REVIEW_START' }, 20000);
    if (r.aborted) return 'cancel';
    if (!res?.ok) {
      addMessage('agent', 'Review mode could not start on this page, so everything stays redacted for this step.', 'error');
      return 'cancel';
    }
    // Nothing to redact (and the name check is finished): carry on
    if (!res.state?.items?.length && !res.state?.checking) {
      // Nothing personal on this page: no need to stop, carry on. The empty
      // choice is kept for this URL, so the page isn't reviewed again.
      await sendToTab(r.tabId, { type: 'REVIEW_COMMIT' }, 3000);
      setStatus('Nothing to redact on this page, continuing');
      if (reason) r.reviewOutcome = 'reviewed';
      return 'send';
    }
    ui.phase = 'review';
    ui.review = { ...res.state, reason };
    setStatus('Waiting for your review');
    publish();
    const choice = await new Promise((resolve) => { r.reviewResolver = resolve; });
    r.reviewResolver = null;
    await sendToTab(r.tabId, { type: choice === 'send' ? 'REVIEW_COMMIT' : 'REVIEW_CANCEL' }, 3000);
    if (!r.aborted) {
      ui.phase = 'working';
      ui.review = null;
      publish();
    }
    if (choice === 'send') r.reviewOutcome = 'reviewed';
    return choice;
  }

  /**
   * Decides whether this step goes through review. Returns
   * { review: <capture options>|null, oneShot: boolean }.
   */
  async function maybeReview(r) {
    const tab = await tabGet(r.tabId);
    const url = tab?.url || '';
    let mode = null;
    let reason = null;
    if (r.reviewArmed || r.agentReview) {
      mode = 'once';
      reason = r.agentReview ? r.agentReviewReason : null;
    } else if (shared.reviewAlways) {
      // Dashboard "Always review before sending": every step, every site,
      // fresh choices each time (forgotten after the step, like 'once')
      warmPiiEngine();
      mode = 'once';
    } else if (isReviewSite(url)) {
      warmPiiEngine();
      const st = await sendToTab(r.tabId, { type: 'REVIEW_STATUS' }, 1500);
      mode = st?.hasDecisions ? 'reuse' : 'site';
    }
    r.reviewArmed = false;
    r.agentReview = false;
    r.agentReviewReason = null;
    if (ui.reviewArmed) { ui.reviewArmed = false; publish(); }
    if (!mode) return { review: null, oneShot: false };
    if (mode === 'reuse') return { review: reviewRequest(r), oneShot: false };
    const choice = await runReview(r, reason);
    if (choice !== 'send') return { review: null, oneShot: false };
    return { review: reviewRequest(r), oneShot: mode === 'once' };
  }

  /** The agent asked to see redacted data: Yes / No in the island. */
  function askAgentReview(r, reason) {
    warmPiiEngine();
    return new Promise((resolve) => {
      r.reviewAskResolver = (yes) => {
        r.reviewAskResolver = null;
        ui.ask = null;
        if (!r.aborted) ui.phase = 'working';
        publish();
        resolve(Boolean(yes));
      };
      showAsk({
        kind: 'review',
        title: 'The agent needs to see some redacted data',
        text: `${reason || 'It cannot finish this task with the data on this page masked.'}\n\nReview the page and choose what it may see? No keeps everything redacted.`,
      });
    });
  }

  // ── ask_user: a question in the chat, answered by typing ────
  /** Shows the agent's question in the island; resolves with the typed answer, or null on Stop. */
  function askInChat(r, question) {
    addMessage('agent', question);
    return new Promise((resolve) => {
      r.replyResolver = (text) => {
        r.replyResolver = null;
        ui.ask = null;
        if (text) addMessage('user', text);
        if (!r.aborted) ui.phase = 'working';
        publish();
        resolve(text == null ? null : String(text).slice(0, 1000));
      };
      setStatus('Waiting for your answer');
      showAsk({ kind: 'question', title: 'PrivSight has a question', text: question });
    });
  }

  // ── Planning call (prompt + bare domain, no page) ───────────
  const withTimeout = (promise, ms, fallback) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);

  async function startPlanning(r, taskGoal, backendTask) {
    // Both are local and quick; capped so they never hold up the plan
    // Calendar: "connected once" is enough here (no token fetch, which can be
    // slow after the 1-hour token expires); the token is renewed when used
    const [calendarConnected, memories] = await Promise.all([
      self.PrivSightGoogle ? withTimeout(self.PrivSightGoogle.isConnected().catch(() => false), 1500, false) : false,
      memoryStore ? withTimeout(memoryStore.pick(taskGoal, r.startUrl).catch(() => []), 1500, []) : [],
    ]);
    r.calendarConnected = Boolean(calendarConnected);
    return AgentBackendClient.postTaskPlan({
      sessionId: r.sessionId,
      task: backendTask,
      domain: r.startUrl,   // reduced to the bare host by the client; no path, query or page content
      memories,
      calendarConnected: r.calendarConnected,
      clientNow: localIsoNow(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  // ── Google Calendar (background/google.js) ──────────────────
  /** The user's local time as ISO 8601 with offset, e.g. 2026-12-02T14:03:00+05:30. */
  function localIsoNow(d = new Date()) {
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      + `${off >= 0 ? '+' : '-'}${pad(off / 60)}:${pad(off % 60)}`;
  }

  /** Yes / no card in the island for calendar questions (kind 'google' or 'calendar'). */
  function askCalendar(r, ask) {
    return new Promise((resolve) => {
      r.googleAskResolver = (yes) => {
        r.googleAskResolver = null;
        ui.ask = null;
        if (!r.aborted) ui.phase = 'working';
        publish();
        resolve(Boolean(yes));
      };
      showAsk(ask);
    });
  }

  function googleErrorText(res) {
    switch (res && res.error) {
      case 'not_configured': return 'Google Calendar is not set up correctly yet (check the OAuth client ID and its redirect URI, see GOOGLE_SETUP.md).';
      case 'needs_interaction': return 'Please connect Google Calendar again (your Google sign-in has expired).';
      case 'cancelled': return 'Google sign-in was cancelled or blocked. While PrivSight is in testing, only accounts added as test users can sign in.';
      case 'missing_scopes': return 'PrivSight needs both calendar permissions (see busy times, add events). Please connect again and keep both ticked.';
      default: return 'Could not connect Google Calendar. Please try again.';
    }
  }

  const mdEscape = (s) => String(s || '').replace(/([\\`*_[\]()#|~>])/g, '\\$1');

  /**
   * Runs a calendar action. Returns the short result for the agent: busy
   * times only, or what happened. Never the token, never real values the
   * agent only knows as [TYPE_N] tokens, never the event link.
   */
  async function runCalendarAction(r, action) {
    const G = self.PrivSightGoogle;
    const cal = action.calendar || {};
    if (!G) return 'Google Calendar is not available; continue without it';
    if (!G.configured()) {
      addMessage('agent', googleErrorText({ error: 'not_configured' }), 'error');
      return 'Google Calendar is not set up; continue without it';
    }
    if (!(await G.status()).connected) {
      const yes = await askCalendar(r, {
        kind: 'google',
        title: 'Connect Google Calendar?',
        text: `${action.reasoning || 'The agent wants to use your calendar for this task.'}\n\n`
          + 'PrivSight only sees when you are busy (never event names, people or places) and adds events only after you click Add. '
          + 'The sign-in stays in Chrome and is never sent to the AI.',
      });
      if (r.aborted) return null;
      if (!yes) return 'the user chose not to connect Google Calendar; continue without it';
      setStatus('Connecting Google Calendar');
      const res = await G.connect();
      if (r.aborted) return null;
      if (!res.ok) {
        addMessage('agent', googleErrorText(res), 'error');
        return 'Google Calendar could not be connected; continue without it';
      }
      r.calendarConnected = true;
    }
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (action.type === 'CHECK_CALENDAR') {
      setStatus('Checking when you are busy');
      const res = await G.freeBusy(cal.from_date, cal.to_date, tz);
      return res.ok ? res.text : `the calendar check failed (${res.error})`;
    }

    // ADD_CALENDAR_EVENT: real values are filled in here, locally, for the card and the event only
    const fill = (v) => (v && r.placeholders.size && typeof PrivSightPlaceholders !== 'undefined'
      ? PrivSightPlaceholders.fillPlaceholders(v, r.placeholders) : v);
    const event = { ...cal, title: fill(cal.title), location: fill(cal.location), details: fill(cal.details) };
    const when = G.describeRange(event.start, event.end, tz);
    const yes = await askCalendar(r, {
      kind: 'calendar',
      title: 'Add to your Google Calendar?',
      text: [event.title, when, event.location, event.details].filter(Boolean).join('\n'),
    });
    if (r.aborted) return null;
    if (!yes) {
      addMessage('agent', 'OK, nothing was added to your calendar.', 'stopped');
      return 'the user declined to add the event';
    }
    setStatus('Adding it to your calendar');
    const res = await G.createEvent(event, tz);
    if (!res.ok) {
      addMessage('agent', `Could not add the event to your calendar (${res.error}).`, 'error');
      return `adding the event failed (${res.error})`;
    }
    // Shown in the island only (kind 'calendar' is never sent back as chat context)
    addMessage('agent', `📅 Added to your calendar: **${mdEscape(event.title)}**, ${when}`
      + (res.htmlLink ? ` · [Open in Google Calendar](${res.htmlLink})` : ''), 'calendar');
    return `event added: ${cal.title} (${when})`;
  }

  // ══════════════════════════════════════════════════════════════
  // AGENT LOOP
  // ══════════════════════════════════════════════════════════════
  function startKeepAlive() {
    // Extension API calls reset the worker's idle timer, so a long backend
    // reply (up to the LLM timeout) can't put the worker to sleep mid-task.
    stopKeepAlive();
    keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20000);
  }

  function stopKeepAlive() {
    if (keepAlive) clearInterval(keepAlive);
    keepAlive = null;
  }

  async function startAgent(prompt, tab) {
    if (!prompt || run || !tab?.id) return;
    if (isRestrictedUrl(tab.url)) {
      addMessage('agent', `PrivSight cannot run on internal browser pages (${tab.url}). Please open a regular website first.`, 'error');
      ui.phase = 'done';
      publish();
      return;
    }

    let domain = 'Unknown';
    try { domain = new URL(tab.url).hostname || 'Unknown'; } catch (_) {}

    const sessionId = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);

    // Same chat: the backend sees each message as a new task, so earlier turns go with it
    const backendTask = withChatContext(prompt);

    AgentBackendClient.resetRequestTimer();
    // tabs: label -> tabId for multi-tab tasks; activeTab is reported with each capture
    const r = {
      sessionId, tabId: tab.id, startTabId: tab.id, startUrl: tab.url, tabs: {}, activeTab: null,
      groupId: ui.groupId != null ? ui.groupId : null,   // the session's tab group: new tabs open into it
      aborted: false, userResumeResolver: null,
      // Review mode: token -> real value, memory only (never stored, never sent)
      placeholders: new Map(), reviewArmed: Boolean(ui.reviewArmed), agentReview: false, agentReviewReason: null,
      reviewOutcome: null, reviewResolver: null, reviewAskResolver: null,
      // Google Calendar: result of the last calendar action, sent with the next step
      toolResult: null, calendarConnected: false, googleAskResolver: null,
      // ask_user: the user's typed answer, sent with the next step
      userReply: null, replyResolver: null,
    };
    // ui.reviewArmed stays on (the button shows it) until a page step uses it (maybeReview)
    // Review may come up on this task: start loading the name finder now
    if (r.reviewArmed || shared.reviewAlways || (shared.reviewSites || []).length) warmPiiEngine();
    run = r;

    ui.tabId = tab.id;
    ui.shown = true;
    // 'thinking': the chat stays open while the task is planned; runAgentLoop
    // switches to 'working' (robot bubble + page lock) only when browser work starts
    ui.phase = 'thinking';
    ui.ask = null;
    ui.status = 'Thinking';
    ui.stats = { found: 0, recognized: 0, removed: 0 };
    ui.plan = null;
    ui.pendingUpdate = false;
    addMessage('user', prompt);

    startKeepAlive();
    try {
      // The page is locked by runAgentLoop, only once real browser work starts
      await runAgentLoop(r, prompt, domain, backendTask);
    } finally {
      if (run === r) run = null;
      // A stopped task can finish after a newer one started: leave that one alone
      if (!run) {
        stopKeepAlive();
        if (ui.phase === 'working' || ui.phase === 'thinking' || ui.phase === 'ask') ui.phase = 'done';
        ui.ask = null;
        ui.status = '';
        publish();
      }
    }
  }

  /**
   * The new request plus the recent conversation, so a follow-up ("now open the
   * second one", "what about the price?") is understood. Only chat text goes
   * with it: the user's own messages and the agent's earlier answers, which were
   * written from already-masked page data. Errors / stop notices are left out.
   */
  const CONTEXT_TURNS = 8;
  const CONTEXT_CHARS = 2000;
  function withChatContext(prompt) {
    // Final answers ('answer') count as context; calendar confirmations ('calendar')
    // never do: they show the real, unmasked event details locally only
    const turns = ui.messages.filter((m) => m.role === 'user' || (m.role === 'agent' && (!m.kind || m.kind === 'answer'))).slice(-CONTEXT_TURNS);
    if (!turns.length) return prompt;
    const lines = [];
    let size = 0;
    for (const m of [...turns].reverse()) {
      const line = `${m.role === 'user' ? 'User' : 'PrivSight'}: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 400)}`;
      if (size + line.length > CONTEXT_CHARS) break;
      lines.unshift(line);
      size += line.length;
    }
    if (!lines.length) return prompt;
    return `Earlier in this conversation (context only):\n${lines.join('\n')}\n\nCurrent request: ${prompt}`;
  }

  async function runAgentLoop(r, taskGoal, domain, backendTask = taskGoal) {
    let turnCount = 0;
    let stepCount = 0;
    let isComplete = false;
    let submittedGateKey = null;
    let prevElements = [];
    // Set when the page changed before the agent's action could run; sent
    // with the next step so the agent knows it was skipped and decides again.
    let discardedReason = null;
    let consecutiveStale = 0;
    // Per-type redaction counts for the dashboard; each distinct value counts
    // once per session (fingerprints only, never values).
    const breakdown = {};
    const seenFindings = new Map();
    const stats = { dataFound: 0, sensitiveRecognized: 0, sensitiveRemoved: 0 };
    const startedAt = Date.now();
    let endStatus = 'incomplete';
    // Local trace for the dashboard: every request/response + every step's
    // screenshot. Screenshots stay on this device unless the agent asks.
    const trace = { seq: 0, step: 0, screenshotId: null, redaction: null, shotWrite: Promise.resolve(null) };
    const counters = { requests: 0, screenshotsCaptured: 0, screenshotsSent: 0 };
    const traceStore = typeof PrivSightTrace !== 'undefined' ? PrivSightTrace : null;
    const onExchange = (ex) => recordExchange(ex, r.sessionId, trace, counters, traceStore);
    AgentBackendClient.onExchange = onExchange;

    let stopLoop = false;
    try {
      applySessionMessage({ type: 'SESSION_START', sessionId: r.sessionId, tabId: r.tabId, taskGoal, domain });

      // ── Planning call: the prompt (+ the bare domain) only. Nothing on the
      // page is touched yet: no lock, no scan, no element numbers. The page is
      // captured only once the plan needs it (observe_page), and never if the
      // plan first opens another site or simply answers in the chat.
      setStatus('Thinking');
      const first = applyTurnResponse(await startPlanning(r, taskGoal, backendTask));
      if (!r.aborted) {
        if (first.is_complete || first.type === 'DONE') {
          // Answered in the chat (a greeting, "what can you do?"): no browser work
          isComplete = true;
          endStatus = 'completed';
          addMessage('agent', first.text || first.summary || 'Done.', 'answer');
          if (memoryStore && first.remember) {
            memoryStore.add(first.remember, r.startUrl).then(refreshMemoryUi).catch(() => {});
          }
        } else if (first.is_failed) {
          stopLoop = true;
          endStatus = 'failed';
          addMessage('agent', first.text || first.summary || 'The agent could not plan this task.', 'error');
        } else {
          // Browser work starts: the chat shrinks to the robot and the agent's tab is locked
          ui.phase = 'working';
          publish();
          await lockPage(r);
          stepCount = 1;
          if (first.type === 'NAVIGATE') await executeNavigateAction(r, withRealValues(r, first));
          else if (first.type === 'NEW_TAB') await executeNewTabAction(r, first);
          else if (first.type === 'SWITCH_TAB') await executeSwitchTabAction(r, first);
          // OBSERVE (or anything else): the loop's first step captures and sends the page
        }
      }

      while (!isComplete && !stopLoop && !r.aborted) {
        if (turnCount >= MAX_SAFETY_TURNS) {
          addMessage('agent', `Safety limit reached (${MAX_SAFETY_TURNS} steps). Stopping automation to protect your session.`, 'error');
          endStatus = 'limit';
          break;
        }

        // ── STEP A: capture sanitized DOM + redacted screenshot ──
        setStatus(`Step ${stepCount + 1}: scanning the page`);
        const stepT0 = performance.now();
        const timing = {};
        // Opt-in review: the user picks what the AI may see on this step
        const stepReview = await maybeReview(r);
        if (r.aborted) break;
        setStatus(`Step ${stepCount + 1}: scanning the page`);
        const capturedState = takePlaceholders(r, await captureTabState(r, 2, stepReview.review));
        timing.captureMs = Math.round(performance.now() - stepT0);
        if (r.aborted) break;

        // Gate detection is local-only: nothing from this page goes to the
        // backend until the user has filled and submitted the form.
        if (capturedState.human_gate && capturedState.human_gate_key !== submittedGateKey) {
          const humanChoice = await pauseForHumanInput(
            r,
            `This page needs your input (${capturedState.human_gate}). Enter it directly on the page, then submit or continue. PrivSight will resume after submission.`
          );
          if (humanChoice !== 'submitted' || r.aborted) {
            // stopAgent() already cleaned up and reported if it set the abort flag
            if (!r.aborted) {
              await AgentBackendClient.deleteSession(r.sessionId);
              addMessage('agent', 'Task stopped.', 'stopped');
              r.aborted = true;
            }
            break;
          }
          submittedGateKey = capturedState.human_gate_key;
          continue;
        }

        // Redaction stats (counted once per distinct value)
        let stepNewItems = 0;
        if (capturedState.stats) {
          const cs = capturedState.stats;
          stats.dataFound += cs.dataFound || 0;
          if (Array.isArray(cs.findings)) {
            cs.findings.forEach(([fp, type]) => {
              if (seenFindings.has(fp)) return;
              seenFindings.set(fp, type);
              breakdown[type] = (breakdown[type] || 0) + 1;
              stepNewItems += 1;
            });
            stats.sensitiveRecognized = seenFindings.size;
            stats.sensitiveRemoved = seenFindings.size;
          } else {
            stats.sensitiveRecognized += cs.sensitiveRecognized || 0;
            stats.sensitiveRemoved += cs.sensitiveRemoved || 0;
            Object.entries(cs.breakdown || {}).forEach(([k, v]) => {
              breakdown[k] = (breakdown[k] || 0) + (v || 0);
            });
            stepNewItems = cs.sensitiveRecognized || 0;
          }
          // Counters for the docked panel (sent with the next status update)
          ui.stats = { found: stats.dataFound, recognized: stats.sensitiveRecognized, removed: stats.sensitiveRemoved };
        }

        // Keep this step's redacted screenshot locally, compressed exactly as
        // it would be sent. It leaves the device only on request_screenshot.
        const compactScreenshotP = capturedState.sanitized_screenshot_b64
          ? AgentBackendClient.compressScreenshot(capturedState.sanitized_screenshot_b64)
          : Promise.resolve('');
        trace.step = stepCount;
        trace.redaction = {
          onPage: capturedState.stats?.breakdown || {},
          newItems: stepNewItems,
          sessionTotal: stats.sensitiveRecognized,
        };
        trace.screenshotId = null;
        trace.shotWrite = Promise.resolve(null);
        if (capturedState.sanitized_screenshot_b64 && traceStore) {
          const shotStep = stepCount;
          trace.screenshotId = `${r.sessionId}:${shotStep}`;
          counters.screenshotsCaptured += 1;
          trace.shotWrite = compactScreenshotP
            .then((b64) => (b64 ? traceStore.addScreenshot({
              sessionId: r.sessionId, step: shotStep, b64,
              url: capturedState.url, title: capturedState.title,
            }) : null))
            .catch((err) => {
              counters.screenshotsCaptured -= 1;
              console.warn('[PrivSight Trace] Could not store screenshot:', err);
              return null;
            });
        }

        // changed_since_last_step (accepted but ignored by the backend)
        const currentElements = capturedState.sanitized_dom || [];
        const changedSinceLastStep = [];
        if (prevElements.length > 0) {
          const prevMap = new Map(prevElements.map((e) => [e.mark_id, e]));
          currentElements.forEach((el) => {
            const prev = prevMap.get(el.mark_id);
            if (!prev || prev.text !== el.text || prev.value !== el.value || prev.redacted !== el.redacted) {
              changedSinceLastStep.push(el.mark_id);
            }
          });
        }
        prevElements = currentElements;

        // ── STEP B: ask the backend ──
        setStatus(`Step ${stepCount + 1}: thinking`);
        const turnPayload = {
          sessionId: r.sessionId,
          taskGoal: backendTask,
          sanitizedDom: currentElements,
          sanitizedScreenshotB64: capturedState.sanitized_screenshot_b64 || '',
          step: stepCount,
          changedSinceLastStep,
          page: { url: capturedState.url, title: capturedState.title, tab: r.activeTab },
          discarded: discardedReason,
          reviewOutcome: r.reviewOutcome,
          toolResult: r.toolResult,
          userReply: r.userReply,
          clientNow: localIsoNow(),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
        r.reviewOutcome = null;
        r.toolResult = null;
        r.userReply = null;
        turnPayload.calendarConnected = r.calendarConnected;
        discardedReason = null;

        const agentT0 = performance.now();
        let turnResponse = applyTurnResponse(await AgentBackendClient.postTurn(turnPayload));
        if (r.aborted) break;

        // Screenshots and page text are sent only on request, against the same
        // page state (and element numbering) as the turn that asked.
        let infoRequests = 0;
        while ((turnResponse.type === 'REQUEST_SCREENSHOT' || turnResponse.type === 'READ_PAGE') && !r.aborted) {
          if (++infoRequests > 3) throw new Error('The agent requested too much extra information for the same page state.');
          if (turnResponse.type === 'READ_PAGE') {
            setStatus(`Step ${stepCount + 1}: reading the page`);
            const pageText = await readTabText(r, 6000, stepReview.review ? reviewRequest(r) : null);
            turnResponse = applyTurnResponse(await AgentBackendClient.postTaskPageText({ sessionId: r.sessionId, pageText }));
          } else {
            const compactScreenshot = await compactScreenshotP;
            if (!compactScreenshot) throw new Error('The agent requested a screenshot, but the page capture did not produce one.');
            turnResponse = applyTurnResponse(await AgentBackendClient.postTaskScreenshot({
              sessionId: r.sessionId,
              task: backendTask,
              step: stepCount,
              elements: currentElements,
              screenshotB64: compactScreenshot,
              precompressed: true,
              page: turnPayload.page,
            }));
          }
        }
        // A one-off review covers this step only: full redaction again next step
        if (stepReview.oneShot) sendToTab(r.tabId, { type: 'REVIEW_FORGET' }, 800);
        if (r.aborted) break;
        timing.agentMs = Math.round(performance.now() - agentT0);

        if (turnResponse.is_complete || turnResponse.type === 'DONE') {
          isComplete = true;
          endStatus = 'completed';
          addMessage('agent', turnResponse.text || turnResponse.summary || 'Task completed while keeping your sensitive data protected.', 'answer');
          if (memoryStore && turnResponse.remember) {
            memoryStore.add(turnResponse.remember, r.startUrl).then(refreshMemoryUi).catch(() => {});
          }
          break;
        }

        if (turnResponse.is_failed) {
          endStatus = 'failed';
          addMessage('agent', turnResponse.text || turnResponse.summary || 'The agent could not complete the task.', 'error');
          break;
        }

        applySessionMessage({ type: 'SESSION_UPDATE', data: { stepIndex: turnCount + 1, currentAction: turnResponse } });

        // ── STEP C: execute the action ──
        let execResult = null;
        const actT0 = performance.now();
        setStatus(`Step ${stepCount + 1}: ${turnResponse.reasoning || 'acting on the page'}`);
        switch (turnResponse.type) {
          case 'CLICK':
          case 'TYPE':
          case 'SELECT_OPTION':
          case 'SET_CHECKED':
            // Tie element actions to the capture they were decided on, so the
            // content script refuses them if the page changed meanwhile. After
            // two discards in a row, only require the same page + element (not
            // an identical label), so a constantly-changing element can't stall us.
            execResult = await executeTabAction(r, {
              ...withRealValues(r, turnResponse),
              snapshot_id: capturedState.snapshot_id || null,
              verify: consecutiveStale >= 2 ? 'loose' : 'strict',
            });
            break;
          case 'SCROLL':
            execResult = await executeTabAction(r, turnResponse);
            break;
          case 'NEW_TAB':
            execResult = await executeNewTabAction(r, turnResponse);
            break;
          case 'SWITCH_TAB':
            execResult = await executeSwitchTabAction(r, turnResponse);
            break;
          case 'NAVIGATE':
            execResult = await executeNavigateAction(r, withRealValues(r, turnResponse));
            break;
          case 'REQUEST_REVIEW': {
            const yes = await askAgentReview(r, turnResponse.reasoning || turnResponse.text);
            if (r.aborted) break;
            if (yes) {
              r.agentReview = true;
              r.agentReviewReason = turnResponse.reasoning || null;
            } else {
              r.reviewOutcome = 'declined';
              addMessage('agent', 'OK, everything stays redacted.', 'stopped');
            }
            break;
          }
          case 'OBSERVE':
            break;   // nothing to do: the next step sends the page
          case 'ASK_USER': {
            // A question in the chat (not a form on the page): wait for the typed answer
            const reply = await askInChat(r, turnResponse.text || 'Could you tell me a bit more?');
            if (r.aborted) break;
            if (reply === null) {
              await AgentBackendClient.deleteSession(r.sessionId);
              addMessage('agent', 'Task stopped.', 'stopped');
              r.aborted = true;
              break;
            }
            r.userReply = reply;
            break;
          }
          case 'CHECK_CALENDAR':
          case 'ADD_CALENDAR_EVENT':
            r.toolResult = await runCalendarAction(r, turnResponse);
            break;
          case 'GO_BACK':
          case 'GO_FORWARD':
            execResult = await executeHistoryAction(r, turnResponse.type);
            break;
          case 'USER': {
            const promptText = turnResponse.text || 'The agent needs your input. Enter it directly on the page, then submit or continue.';
            const userChoice = await pauseForHumanInput(r, `${promptText} Your entries stay on this page and are not sent to the agent. Submit or continue when finished.`);
            if (userChoice !== 'submitted' || r.aborted) {
              if (!r.aborted) {
                await AgentBackendClient.deleteSession(r.sessionId);
                addMessage('agent', 'Task stopped.', 'stopped');
                r.aborted = true;
              }
              break;
            }
            if (capturedState.human_gate) submittedGateKey = capturedState.human_gate_key;
            break;
          }
          default:
            console.warn(`[PrivSight Runner] Unknown action type: ${turnResponse.type}`);
        }
        if (execResult?.stale) {
          // Nothing was done on the page. Re-read it and let the agent decide again.
          discardedReason = execResult.reason || 'the page changed';
          consecutiveStale += 1;
          setStatus(`Page changed while deciding (${discardedReason}). Re-reading the page`);
        } else {
          consecutiveStale = 0;
        }

        if (turnResponse.type !== 'USER') timing.actionMs = Math.round(performance.now() - actT0);
        timing.totalMs = Math.round(performance.now() - stepT0);
        if (trace.screenshotId && traceStore) {
          const id = trace.screenshotId;
          trace.shotWrite.then((ok) => ok && traceStore.updateScreenshot(id, { timing })).catch(() => {});
        }

        turnCount++;
        stepCount++;
      }

      stats.sensitiveRemoved = stats.sensitiveRecognized;
      if (!isComplete && r.aborted && endStatus === 'incomplete') endStatus = 'stopped';
      // A task stopped from the island was already cleaned up by stopAgent()
      if (!r.cleanedUp) {
        await unlockPage(r);
        applySessionMessage({ type: 'SESSION_END' });
        // Finished (done / failed / step limit): close this task's WebSocket now
        // instead of leaving it open until the next prompt replaces it.
        await AgentBackendClient.deleteSession(r.sessionId).catch(() => {});
      }
    } catch (error) {
      endStatus = r.aborted ? 'stopped' : 'error';
      if (!r.aborted) {
        console.error('[PrivSight Runner] Execution failed:', error);
        const msg = error.message?.includes('Failed to fetch') || error.message?.includes('WebSocket')
          ? `Could not connect to the PrivSight backend at ${AgentBackendClient.WS_URL}. Please make sure it is running.`
          : `Agent error: ${error.message}`;
        addMessage('agent', msg, 'error');
      }
      if (!r.cleanedUp) {
        await unlockPage(r);
        applySessionMessage({ type: 'SESSION_END' });
        AgentBackendClient.deleteSession(r.sessionId).catch(() => {});
      }
    } finally {
      if (AgentBackendClient.onExchange === onExchange) AgentBackendClient.onExchange = null;
      // Placeholders and review choices end with the task
      clearReviewMemory(r);
      // Persist every session that talked to the backend, whatever the outcome
      if (counters.requests + counters.screenshotsCaptured > 0) {
        persistSession({
          id: Date.now(),
          sessionId: r.sessionId,
          timestamp: new Date(startedAt).toISOString(),
          domain,
          prompt: taskGoal,
          status: endStatus,
          dataFound: stats.dataFound,
          sensitiveRecognized: stats.sensitiveRecognized,
          sensitiveRemoved: stats.sensitiveRemoved,
          protectionRate: stats.sensitiveRecognized > 0
            ? Math.round((stats.sensitiveRemoved / stats.sensitiveRecognized) * 100)
            : 100,
          breakdown,
          uniqueCounting: true,
          steps: stepCount,
          durationMs: Date.now() - startedAt,
          requests: counters.requests,
          screenshotsCaptured: counters.screenshotsCaptured,
          screenshotsSent: counters.screenshotsSent,
        }).catch((err) => console.warn('[PrivSight] Could not save session history:', err));
      }
    }
  }

  /** Cancels the running task (island stop button) and tells the backend. */
  async function stopAgent() {
    const r = run;
    if (!r) return;
    r.aborted = true;
    r.cleanedUp = true;
    // Free the runner now: the old loop may still be waiting on the network,
    // and the user can start a new task straight away.
    run = null;
    stopKeepAlive();
    applySessionMessage({ type: 'SESSION_END' });
    if (r.userResumeResolver) r.userResumeResolver('cancel');
    if (r.reviewResolver) r.reviewResolver('cancel');
    if (r.reviewAskResolver) r.reviewAskResolver(false);
    if (r.googleAskResolver) r.googleAskResolver(false);
    if (r.replyResolver) r.replyResolver(null);
    sendToTab(r.tabId, { type: 'REVIEW_CANCEL' }, 800);
    clearReviewMemory(r);
    ui.review = null;
    AgentBackendClient.deleteSession(r.sessionId).catch(() => {});
    ui.phase = 'done';
    ui.ask = null;
    addMessage('agent', 'Task stopped.', 'stopped');
    await unlockPage(r);
    // A page load or scan that was already on its way can bring the lock back:
    // unlock once more shortly after, unless a new task is using that tab.
    [1500, 4000].forEach((ms) => setTimeout(() => {
      if (!run || run.tabId !== r.tabId) unlockTab(r.tabId);
    }, ms));
  }

  // ══════════════════════════════════════════════════════════════
  // LOCAL TRACE + HISTORY (read by the dashboard)
  // ══════════════════════════════════════════════════════════════
  /**
   * Writes one backend exchange to the local trace. The stored request is the
   * exact payload sent, except a screenshot's base64 is swapped for a pointer
   * to the stored image (same bytes) so the log stays readable.
   */
  function recordExchange(ex, loopSessionId, trace, counters, store) {
    const payload = ex.payload || {};
    const sessionId = String(payload.session_id || loopSessionId);
    if (sessionId !== String(loopSessionId)) return; // a previous session's late stop
    const kind = String(payload.type || 'unknown');
    let request = payload;
    let screenshotId = null;
    if (payload.snapshot && payload.snapshot.screenshot_b64) {
      const b64 = payload.snapshot.screenshot_b64;
      screenshotId = trace.screenshotId;
      request = {
        ...payload,
        snapshot: {
          ...payload.snapshot,
          screenshot_b64: `<JPEG screenshot, ${Math.round((b64.length * 3) / 4 / 1024)} KB - shown in the screenshot panel>`,
        },
      };
    }
    if (kind !== 'stop') counters.requests += 1;
    if (kind === 'screenshot') {
      counters.screenshotsSent += 1;
      if (screenshotId && store) {
        trace.shotWrite.then(() => store.markScreenshotSent(screenshotId)).catch(() => {});
      }
    }
    if (!store) return;
    store.addExchange({
      sessionId,
      seq: trace.seq++,
      step: payload.snapshot?.step ?? trace.step,
      kind,
      ts: ex.startedAt,
      latencyMs: ex.finishedAt - ex.startedAt,
      requestBytes: ex.bytes,
      request,
      response: ex.response ?? null,
      error: ex.error || null,
      screenshotId,
      redaction: kind === 'start' || kind === 'step' ? trace.redaction : null,
    }).catch((err) => console.warn('[PrivSight Trace] Could not store exchange:', err));
  }

  function persistSession(sessionData) {
    return new Promise((resolve) => {
      chrome.storage.local.get({ 'privsight-history': [] }, (result) => {
        const history = result['privsight-history'];
        history.push(sessionData);
        chrome.storage.local.set({ 'privsight-history': history }, resolve);
      });
    });
  }

  global.PrivSightRunner = { toggleIsland, stopAgent, armReview };
})(self);
