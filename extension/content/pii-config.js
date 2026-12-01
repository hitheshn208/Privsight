/*
 * Shared settings for PrivSight's page features.
 *
 * Saved logins (website-specific credentials) live in chrome.storage.local
 * under storageKeys.credentials and are edited on profile/profile.html. Only
 * the background service worker hands them out, and only to a page of the
 * exact origin a login was saved for (see background/credentials.js).
 * Content scripts never read the credential store directly, and credentials
 * are never sent to the PrivSight backend.
 */
(() => {
  'use strict';

  Object.defineProperty(globalThis, 'PrivSightConfig', {
    value: Object.freeze({
      storageKeys: Object.freeze({
        credentials: 'privsightCredentials', // [{ id, origin, username, secret: {iv, data} (AES-GCM, see background/vault.js), autofill, autoSubmit, createdAt, updatedAt }]
        guard: 'privsightPiiGuard',          // { enabled } text-box PII warning (pii-guard.js)
      }),
    }),
    configurable: true,
    enumerable: false,
    writable: false,
  });
})();
