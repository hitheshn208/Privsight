/**
 * PrivSight — screenshot of the requesting tab only (background/tab-capture.js)
 *
 * chrome.tabs.captureVisibleTab(windowId) photographs whatever tab is in front
 * in that window. While the agent works in its tab, the user may switch to
 * another tab in the same window: capturing then would grab the USER's page,
 * which was never redacted. So a capture is only taken when the tab asking for
 * it is the active tab of its window; otherwise it is refused and the content
 * script falls back to rendering its own (redacted) DOM with html2canvas.
 *
 * UMD: service worker (importScripts) and node tests.
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.PrivSightTabCapture = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function call(fn, ...args) {
    return new Promise((resolve) => {
      try {
        fn(...args, (value) => resolve({ value, error: globalThis.chrome?.runtime?.lastError || null }));
      } catch (err) {
        resolve({ value: undefined, error: err });
      }
    });
  }

  /**
   * @param {object} chromeApi  chrome (or a fake in tests)
   * @param {object} sender     runtime.onMessage sender
   * @returns {Promise<{ok: true, dataUrl: string} | {ok: false, error: string}>}
   */
  async function captureSenderTab(chromeApi, sender) {
    const tab = sender && sender.tab;
    if (!tab || tab.id == null || tab.windowId == null) return { ok: false, error: 'no_tab' };
    const active = await call(chromeApi.tabs.query.bind(chromeApi.tabs), { active: true, windowId: tab.windowId });
    const front = Array.isArray(active.value) ? active.value[0] : null;
    if (!front || front.id !== tab.id) return { ok: false, error: 'tab_not_visible' };
    const shot = await call(chromeApi.tabs.captureVisibleTab.bind(chromeApi.tabs), tab.windowId, { format: 'png' });
    if (shot.error || !shot.value) return { ok: false, error: String(shot.error?.message || 'capture_failed') };
    return { ok: true, dataUrl: shot.value };
  }

  return { captureSenderTab };
});
