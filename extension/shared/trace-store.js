/**
 * PrivSight - Request trace store (shared/trace-store.js)
 *
 * Local-only record of every exchange with the backend, plus the redacted
 * screenshot captured on every agent step. Screenshots are stored whether or
 * not they were sent; `sent` says whether the backend ever received one.
 *
 * Lives in the extension origin's IndexedDB, so the side panel (writer) and
 * the dashboard / session pages (readers) share it. Nothing here is ever
 * uploaded. Writers broadcast on CHANNEL so open pages refresh live.
 *
 * Stores
 *   exchanges   { id++, sessionId, seq, step, kind, ts, latencyMs,
 *                 request, requestBytes, response, error, screenshotId }
 *   screenshots { id: "<sessionId>:<step>", sessionId, step, ts, url, title,
 *                 blob (JPEG, exactly the bytes that are / would be sent),
 *                 bytes, sent, sentAt }
 */
(function (global) {
  'use strict';

  const DB_NAME = 'privsight-trace';
  const DB_VERSION = 1;
  const CHANNEL = 'privsight-trace';

  let dbPromise = null;
  let channel = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('exchanges')) {
          const s = db.createObjectStore('exchanges', { keyPath: 'id', autoIncrement: true });
          s.createIndex('sessionId', 'sessionId', { unique: false });
        }
        if (!db.objectStoreNames.contains('screenshots')) {
          const s = db.createObjectStore('screenshots', { keyPath: 'id' });
          s.createIndex('sessionId', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  function notify(sessionId, what) {
    try {
      if (!channel) channel = new BroadcastChannel(CHANNEL);
      channel.postMessage({ sessionId, what, ts: Date.now() });
    } catch (_) { /* BroadcastChannel unavailable */ }
  }

  function subscribe(fn) {
    try {
      const ch = new BroadcastChannel(CHANNEL);
      ch.onmessage = (e) => fn(e.data || {});
      return () => ch.close();
    } catch (_) {
      return () => {};
    }
  }

  async function tx(stores, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
      result = fn(t);
    });
  }

  const reqAsPromise = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

  function b64ToBlob(b64, type = 'image/jpeg') {
    const clean = String(b64 || '').replace(/^data:image\/[a-zA-Z+.-]+;base64,/, '');
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  // ── Writes (side panel) ─────────────────────────────────────

  async function addScreenshot({ sessionId, step, b64, url, title }) {
    if (!sessionId || !b64) return null;
    const blob = b64ToBlob(b64);
    const rec = {
      id: `${sessionId}:${step}`,
      sessionId: String(sessionId),
      step,
      ts: Date.now(),
      url: url || null,
      title: title || null,
      blob,
      bytes: blob.size,
      sent: false,
      sentAt: null,
    };
    await tx(['screenshots'], 'readwrite', (t) => t.objectStore('screenshots').put(rec));
    notify(sessionId, 'screenshot');
    return rec.id;
  }

  /** Merges `patch` into a stored screenshot record (no-op if it is missing). */
  async function updateScreenshot(id, patch) {
    if (!id || !patch) return;
    let sessionId = null;
    await tx(['screenshots'], 'readwrite', (t) => {
      const store = t.objectStore('screenshots');
      const g = store.get(id);
      g.onsuccess = () => {
        const rec = g.result;
        if (!rec) return;
        sessionId = rec.sessionId;
        store.put({ ...rec, ...patch });
      };
    });
    if (sessionId) notify(sessionId, 'screenshot');
  }

  function markScreenshotSent(id) {
    return updateScreenshot(id, { sent: true, sentAt: Date.now() });
  }

  async function addExchange(rec) {
    if (!rec || !rec.sessionId) return null;
    const row = { ...rec, sessionId: String(rec.sessionId) };
    let id = null;
    await tx(['exchanges'], 'readwrite', (t) => {
      const r = t.objectStore('exchanges').add(row);
      r.onsuccess = () => { id = r.result; };
    });
    notify(row.sessionId, 'exchange');
    return id;
  }

  // ── Reads (dashboard / session page) ───────────────────────

  async function getAllByIndex(store, sessionId) {
    const db = await open();
    const t = db.transaction([store], 'readonly');
    return reqAsPromise(t.objectStore(store).index('sessionId').getAll(String(sessionId)));
  }

  async function getSession(sessionId) {
    const [exchanges, screenshots] = await Promise.all([
      getAllByIndex('exchanges', sessionId),
      getAllByIndex('screenshots', sessionId),
    ]);
    exchanges.sort((a, b) => (a.seq - b.seq) || (a.id - b.id));
    screenshots.sort((a, b) => a.step - b.step);
    return { exchanges, screenshots };
  }

  // ── Deletes ─────────────────────────────────────────────────

  async function deleteSession(sessionId) {
    if (!sessionId) return { exchanges: 0, screenshots: 0 };
    const counts = { exchanges: 0, screenshots: 0 };
    await tx(['exchanges', 'screenshots'], 'readwrite', (t) => {
      ['exchanges', 'screenshots'].forEach((name) => {
        const idx = t.objectStore(name).index('sessionId');
        const cur = idx.openKeyCursor(IDBKeyRange.only(String(sessionId)));
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return;
          t.objectStore(name).delete(c.primaryKey);
          counts[name] += 1;
          c.continue();
        };
      });
    });
    notify(sessionId, 'deleted');
    return counts;
  }

  async function clearAll() {
    await tx(['exchanges', 'screenshots'], 'readwrite', (t) => {
      t.objectStore('exchanges').clear();
      t.objectStore('screenshots').clear();
    });
    notify(null, 'cleared');
  }

  global.PrivSightTrace = {
    open,
    subscribe,
    addScreenshot,
    updateScreenshot,
    markScreenshotSent,
    addExchange,
    getSession,
    deleteSession,
    clearAll,
  };
})(typeof window !== 'undefined' ? window : self);
