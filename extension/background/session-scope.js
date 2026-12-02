/**
 * PrivSight — which session a tab belongs to (background/session-scope.js)
 *
 * A PrivSight session (chat, plan, review choices) lives in one Chrome tab
 * group: every tab in the group shares it, tabs outside it show no island.
 * Tabs that can't be grouped (pinned tabs, popup windows) get a session of
 * their own.
 *
 *   scopeOf(tab)  -> "g:<groupId>" | "t:<tabId>" | null
 *
 * UMD: service worker (importScripts) and node tests.
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.PrivSightScope = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const NO_GROUP = -1;   // chrome.tabGroups.TAB_GROUP_ID_NONE

  const inGroup = (tab) => Boolean(tab) && Number.isInteger(tab.groupId) && tab.groupId !== NO_GROUP;

  function scopeOf(tab) {
    if (!tab || tab.id == null) return null;
    return inGroup(tab) ? `g:${tab.groupId}` : `t:${tab.id}`;
  }

  /** Group id of a "g:" scope, else null. */
  function groupOf(scope) {
    const m = /^g:(\d+)$/.exec(String(scope || ''));
    return m ? Number(m[1]) : null;
  }

  /** Tab id of a "t:" scope, else null. */
  function tabOf(scope) {
    const m = /^t:(\d+)$/.exec(String(scope || ''));
    return m ? Number(m[1]) : null;
  }

  /** Can this tab be put in a group? (pinned tabs and popup / app windows can't) */
  function groupable(tab, windowType) {
    return Boolean(tab) && !tab.pinned && (windowType == null || windowType === 'normal');
  }

  return { NO_GROUP, inGroup, scopeOf, groupOf, tabOf, groupable };
});
