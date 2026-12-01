/**
 * PrivSight — Background Service Worker
 *
 * Responsibilities:
 *  1. Run the agent loop and drive the floating island UI on the page
 *     (agent-runner.js). Clicking the extension icon shows / hides the island.
 *  2. Keep the execution state that content scripts read after navigations.
 *  3. Host the local PII engine (offscreen document) and screenshot capture.
 */

// Backend client (AgentBackendClient), local trace store and the agent runner
importScripts('../shared/trace-store.js', '../shared/memory-store.js', '../shared/placeholders.js', '../sidepanel/session.js', 'agent-runner.js', '../shared/vault-crypto.js', 'vault.js', 'credentials.js', 'google.js');

// ── Extension icon toggles the floating island ───────────
// The side panel is retired; make sure a panel behaviour saved by an older
// version doesn't swallow the icon click.
function disablePanelOnClick() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  }
}
disablePanelOnClick();

chrome.action.onClicked.addListener((tab) => {
  self.PrivSightRunner.toggleIsland(tab);
});

// Alt+R (manifest "commands"): review the next step before anything is sent
if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'review-next-step') self.PrivSightRunner.armReview();
  });
}


// ── Lifecycle logging ────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  console.log('[PrivSight] Extension installed and ready (v2.1 — floating island).');
  disablePanelOnClick();
  warmUpPiiEngine();
});

// ── Local PII Engine (offscreen document hosting the NER model) ──
// Content scripts can't start extension workers and the service worker has no DOM,
// so the engine + model live in one offscreen document shared by all tabs.
const OFFSCREEN_URL = 'offscreen/ner.html';
let creatingOffscreen = null;

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error('Offscreen API unavailable');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: 'Runs the local PII/NER model so page data is redacted on-device.',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function sendToPiiEngine(message) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

function warmUpPiiEngine() {
  sendToPiiEngine({ type: 'PII_WARMUP' }).catch((err) => {
    console.warn('[PrivSight SW] PII engine warm-up failed:', err?.message || err);
  });
}

chrome.runtime.onStartup.addListener(warmUpPiiEngine);

// ── Execution State Persistence (chrome.storage.session) ──
const SESSION_STATE_KEY = 'privsight_execution_state';

async function getExecutionState() {
  return new Promise((resolve) => {
    if (!chrome.storage?.session) {
      resolve(null);
      return;
    }
    chrome.storage.session.get([SESSION_STATE_KEY], (res) => {
      resolve(res?.[SESSION_STATE_KEY] || null);
    });
  });
}

async function setExecutionState(state) {
  return new Promise((resolve) => {
    if (!chrome.storage?.session) {
      resolve();
      return;
    }
    chrome.storage.session.set({ [SESSION_STATE_KEY]: state }, () => {
      resolve();
    });
  });
}

async function clearExecutionState() {
  return new Promise((resolve) => {
    if (!chrome.storage?.session) {
      resolve();
      return;
    }
    chrome.storage.session.remove([SESSION_STATE_KEY], () => {
      resolve();
    });
  });
}

/**
 * Updates the execution state content scripts read on every page load (it is
 * how the Aurora overlay comes back after the agent navigates).
 *   AGENT_WORKING { tabId } | AGENT_IDLE | SESSION_START {...} | SESSION_UPDATE { data } | SESSION_END
 */
async function applySessionMessage(msg) {
  if (msg.type === 'AGENT_WORKING' && msg.tabId) {
    const state = (await getExecutionState()) || {};
    state.tabId = msg.tabId;
    state.isOverlayActive = true;
    state.updatedAt = Date.now();
    await setExecutionState(state);
  } else if (msg.type === 'AGENT_IDLE') {
    const state = await getExecutionState();
    if (state) {
      state.isOverlayActive = false;
      state.updatedAt = Date.now();
      await setExecutionState(state);
    }
  } else if (msg.type === 'SESSION_START') {
    warmUpPiiEngine();
    await setExecutionState({
      sessionId: msg.sessionId,
      tabId: msg.tabId,
      taskGoal: msg.taskGoal || '',
      domain: msg.domain || '',
      status: 'running',
      isRunning: true,
      isOverlayActive: true,
      stepIndex: 0,
      updatedAt: Date.now(),
    });
  } else if (msg.type === 'SESSION_UPDATE') {
    const state = (await getExecutionState()) || {};
    Object.assign(state, msg.data || {}, { updatedAt: Date.now() });
    await setExecutionState(state);
  } else if (msg.type === 'SESSION_END') {
    await clearExecutionState();
  }
}

// ── Track connected sidepanels, popups, and content scripts ─
chrome.runtime.onConnect.addListener((port) => {
  // Content script connection (agent.js)
  if (port.name === 'privsight-agent') {
    port.onMessage.addListener(async (msg) => {
      if (msg.type === 'GET_STATE') {
        const state = await getExecutionState();
        try {
          port.postMessage({ type: 'STATE_RESPONSE', state });
        } catch (_) {
          // Port closed during navigation/bfcache transition; quietly ignore
        }
      } else if (msg.type === 'STEP_DONE') {
        const state = await getExecutionState();
        if (state) {
          state.stepIndex = (state.stepIndex || 0) + 1;
          state.lastStepResult = msg.result || null;
          state.updatedAt = Date.now();
          await setExecutionState(state);
        }
      }
    });

    port.onDisconnect.addListener(() => {
      // Expected lifecycle event during tab navigation or bfcache; do not treat as error
      void chrome.runtime.lastError;
      console.debug('[PrivSight Background] Content script port disconnected (normal navigation/bfcache).');
    });
    return;
  }

  // Side panel / popup connection (legacy UIs; the agent runner calls
  // applySessionMessage() directly)
  if (port.name === 'privsight-sidepanel' || port.name === 'privsight-popup') {
    let targetTabId = null;

    port.onMessage.addListener(async (msg) => {
      if (msg.type === 'AGENT_WORKING' && msg.tabId) targetTabId = msg.tabId;
      else if (msg.type === 'AGENT_IDLE') targetTabId = null;
      else if (msg.type === 'SESSION_START') targetTabId = msg.tabId || targetTabId;
      await applySessionMessage(msg);
    });

    port.onDisconnect.addListener(async () => {
      const disconnectedTabId = targetTabId;
      // Debounce disconnect cleanup to avoid killing Aurora overlay during normal MV3 port recycles
      setTimeout(async () => {
        const state = await getExecutionState();
        if (!state || !state.isRunning) {
          await clearExecutionState();
          if (disconnectedTabId) {
            chrome.tabs.sendMessage(disconnectedTabId, { type: 'STOP_AGENT', immediate: true }, () => {
              void chrome.runtime.lastError;
            });
          }
        }
      }, 2500);
    });
  }
});

// ── Relay and Message Support ───────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'CAPTURE_VISIBLE_TAB') {
    const windowId = sender.tab?.windowId || null;
    try {
      chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
        if (chrome.runtime.lastError) {
          console.warn('[PrivSight SW] captureVisibleTab error:', chrome.runtime.lastError.message);
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, dataUrl });
        }
      });
    } catch (err) {
      console.warn('[PrivSight SW] captureVisibleTab exception:', err);
      sendResponse({ ok: false, error: err.message });
    }
    return true; // Keep message channel open for asynchronous sendResponse
  }

  // Content script -> offscreen PII engine (entities per text, computed locally)
  if (message.type === 'PII_ANALYZE' && message.target !== 'offscreen') {
    sendToPiiEngine({ type: 'PII_ANALYZE', texts: message.texts || [] })
      .then((res) => sendResponse(res || { ok: false, error: 'No response from PII engine' }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.action === 'UPDATE_CLICKABLES') {
    sendResponse({ ok: true });
    return true;
  }
  return false;
});

