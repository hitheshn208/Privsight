/**
 * PrivSight — Google sign-in + Calendar (background/google.js)
 *
 * Sign-in uses chrome.identity (the Google account of this Chrome profile).
 * The OAuth token lives only in Chrome's identity cache and is used only here,
 * in the background worker: it is never stored by PrivSight, never sent to a
 * page, the island, the PrivSight backend or the AI.
 *
 * Scopes (manifest "oauth2"): calendar.freebusy (busy times only, never event
 * details) and calendar.events.owned (create events, after the user clicks Add).
 *
 *   PrivSightGoogle.status()                       -> { configured, connected }
 *   PrivSightGoogle.connect()                      -> { ok } | { ok: false, error, missing? }
 *   PrivSightGoogle.disconnect()                   -> { ok }   (revokes the token)
 *   PrivSightGoogle.freeBusy(fromDate, toDate, tz) -> { ok, busy: [{start, end}], text }
 *   PrivSightGoogle.createEvent(event, tz)         -> { ok, htmlLink }
 *
 * Messages from PrivSight's own extension pages only: GOOGLE_STATUS / GOOGLE_CONNECT / GOOGLE_DISCONNECT.
 */
(function (global) {
  'use strict';

  const FLAG_KEY = 'privsightGoogle';     // { connected, at } -- no token
  const API = 'https://www.googleapis.com/calendar/v3';
  const REVOKE = 'https://oauth2.googleapis.com/revoke';
  const MAX_DAYS = 31;
  const DAY_MS = 24 * 60 * 60 * 1000;

  const oauth = () => (chrome.runtime.getManifest?.() || {}).oauth2 || {};
  const scopes = () => (Array.isArray(oauth().scopes) ? oauth().scopes : []);
  const configured = () => {
    const id = String(oauth().client_id || '');
    return /\.apps\.googleusercontent\.com$/.test(id) && !/PASTE_YOUR_CLIENT_ID/.test(id);
  };

  // ── Tokens (Chrome's identity cache) ────────────────────────
  function errorCode(message) {
    const m = String(message || '').toLowerCase();
    if (/client id|bad client|invalid_client|oauth2 client/.test(m)) return 'not_configured';
    if (/not signed in|sign in to chrome|user is not signed in/.test(m)) return 'chrome_signed_out';
    if (/did not approve|denied|cancel|closed|access_denied|not granted|interaction required/.test(m)) return 'cancelled';
    return 'failed';
  }

  function getAuthToken(interactive) {
    return new Promise((resolve) => {
      if (!chrome.identity?.getAuthToken) { resolve({ error: 'unsupported' }); return; }
      try {
        chrome.identity.getAuthToken({ interactive: Boolean(interactive), scopes: scopes() }, (result, granted) => {
          const err = chrome.runtime.lastError;
          if (err) { resolve({ error: errorCode(err.message), detail: err.message }); return; }
          // Chrome returns { token, grantedScopes } (older versions: token, scopes)
          const token = typeof result === 'string' ? result : result?.token;
          const grantedScopes = (result && typeof result === 'object' && result.grantedScopes) || granted || null;
          resolve(token ? { token, grantedScopes } : { error: 'failed' });
        });
      } catch (e) {
        resolve({ error: 'failed', detail: e?.message });
      }
    });
  }

  function dropToken(token) {
    return new Promise((resolve) => {
      try { chrome.identity.removeCachedAuthToken({ token }, () => { void chrome.runtime.lastError; resolve(); }); } catch (_) { resolve(); }
    });
  }

  async function setFlag(connected) {
    if (connected) await chrome.storage.local.set({ [FLAG_KEY]: { connected: true, at: Date.now() } });
    else await chrome.storage.local.remove(FLAG_KEY);
  }

  // ── Public API ──────────────────────────────────────────────
  async function status() {
    if (!configured()) return { configured: false, connected: false };
    const items = await chrome.storage.local.get(FLAG_KEY);
    if (!items[FLAG_KEY]?.connected) return { configured: true, connected: false };
    const t = await getAuthToken(false);
    return { configured: true, connected: Boolean(t.token) };
  }

  async function connect() {
    if (!configured()) return { ok: false, error: 'not_configured' };
    const t = await getAuthToken(true);
    if (!t.token) return { ok: false, error: t.error || 'failed' };
    if (Array.isArray(t.grantedScopes)) {
      // Google lets people untick permissions on the consent screen
      const missing = scopes().filter((s) => !t.grantedScopes.includes(s));
      if (missing.length) {
        await dropToken(t.token);
        return { ok: false, error: 'missing_scopes', missing };
      }
    }
    await setFlag(true);
    return { ok: true };
  }

  async function disconnect() {
    const t = await getAuthToken(false);
    if (t.token) {
      try {
        await fetch(REVOKE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `token=${encodeURIComponent(t.token)}`,
        });
      } catch (_) { /* offline: the local token is still dropped */ }
      await dropToken(t.token);
    }
    try { await new Promise((r) => chrome.identity.clearAllCachedAuthTokens(() => { void chrome.runtime.lastError; r(); })); } catch (_) {}
    await setFlag(false);
    return { ok: true };
  }

  /** Calendar API call with the cached token; one retry with a fresh token on 401. */
  async function api(path, init = {}, retry = true) {
    const t = await getAuthToken(false);
    if (!t.token) return { ok: false, error: 'not_connected' };
    let resp;
    try {
      resp = await fetch(API + path, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/json' },
      });
    } catch (_) {
      return { ok: false, error: 'network' };
    }
    if (resp.status === 401) {
      await dropToken(t.token);
      if (retry) return api(path, init, false);
      await setFlag(false);
      return { ok: false, error: 'not_connected' };
    }
    if (resp.status === 403) return { ok: false, error: 'forbidden' };
    if (!resp.ok) return { ok: false, error: `http_${resp.status}` };
    return { ok: true, data: await resp.json().catch(() => ({})) };
  }

  // ── Formatting (times only) ─────────────────────────────────
  const validZone = (tz) => {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch (_) { return false; }
  };

  function fmt(tz) {
    return {
      day: new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz }),
      time: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }),
    };
  }

  const tidy = (s) => s.replace(/,/g, '');

  /** "Sat 5 Dec, 16:00–16:30" (or across days: "Sat 5 Dec 22:00 – Sun 6 Dec 01:00"). */
  function describeRange(start, end, tz) {
    const zone = validZone(tz) ? tz : undefined;
    const f = fmt(zone);
    const a = new Date(start);
    const b = new Date(end);
    if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return '';
    const da = tidy(f.day.format(a));
    const db = tidy(f.day.format(b));
    return da === db ? `${da}, ${f.time.format(a)}–${f.time.format(b)}` : `${da} ${f.time.format(a)} – ${db} ${f.time.format(b)}`;
  }

  /** Local midnight of YYYY-MM-DD in the worker's (= the user's) time zone. */
  function dayStart(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text || ''))) return null;
    const d = new Date(`${text}T00:00:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  async function freeBusy(fromDate, toDate, timeZone) {
    const from = dayStart(fromDate);
    const to = dayStart(toDate);
    if (!from || !to || to < from) return { ok: false, error: 'bad_range' };
    if ((to - from) / DAY_MS > MAX_DAYS) return { ok: false, error: 'range_too_long' };
    const tz = validZone(timeZone) ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timeMax = new Date(to.getTime() + DAY_MS);
    const res = await api('/freeBusy', {
      method: 'POST',
      body: JSON.stringify({ timeMin: from.toISOString(), timeMax: timeMax.toISOString(), timeZone: tz, items: [{ id: 'primary' }] }),
    });
    if (!res.ok) return res;
    const cal = res.data?.calendars?.primary || {};
    if (Array.isArray(cal.errors) && cal.errors.length) return { ok: false, error: 'calendar_error' };
    // Only start/end are read: free/busy has no titles, people or places
    const busy = (Array.isArray(cal.busy) ? cal.busy : [])
      .map((b) => ({ start: String(b.start || ''), end: String(b.end || '') }))
      .filter((b) => !Number.isNaN(Date.parse(b.start)) && !Number.isNaN(Date.parse(b.end)));

    const f = fmt(tz);
    const days = [];
    for (let t = from.getTime(); t < timeMax.getTime(); t += DAY_MS) {
      const label = tidy(f.day.format(new Date(t + 12 * 60 * 60 * 1000)));   // midday avoids DST edges
      if (!days.includes(label)) days.push(label);
    }
    const byDay = new Map(days.map((d) => [d, []]));
    for (const b of busy) {
      const a = new Date(b.start);
      const z = new Date(b.end);
      const da = tidy(f.day.format(a));
      const dz = tidy(f.day.format(new Date(z.getTime() - 1)));
      const slot = da === dz ? `${f.time.format(a)}–${f.time.format(z)}` : `${f.time.format(a)}–${dz} ${f.time.format(z)}`;
      if (!byDay.has(da)) byDay.set(da, []);
      byDay.get(da).push(slot);
    }
    const parts = [...byDay.entries()].map(([d, slots]) => `${d}: ${slots.length ? slots.join(', ') : 'free all day'}`);
    const text = `Busy times (${tz}), nothing else is known about them: ${parts.join('; ')}.`.slice(0, 1800);
    return { ok: true, busy, text };
  }

  async function createEvent(event, timeZone) {
    const title = String(event?.title || '').trim().slice(0, 200);
    const start = new Date(String(event?.start || ''));
    const end = new Date(String(event?.end || ''));
    if (!title || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return { ok: false, error: 'bad_event' };
    const tz = validZone(timeZone) ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const body = {
      summary: title,
      start: { dateTime: start.toISOString(), timeZone: tz },
      end: { dateTime: end.toISOString(), timeZone: tz },
    };
    const location = String(event?.location || '').trim().slice(0, 300);
    const details = String(event?.details || '').trim().slice(0, 2000);
    if (location) body.location = location;
    body.description = `${details ? `${details}\n\n` : ''}Added with PrivSight.`;
    const res = await api('/calendars/primary/events', { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) return res;
    const link = String(res.data?.htmlLink || '');
    return { ok: true, htmlLink: /^https:\/\/(www\.)?google\.com\/calendar\//.test(link) ? link : null };
  }

  global.PrivSightGoogle = Object.freeze({ status, connect, disconnect, freeBusy, createEvent, describeRange, configured });

  // ── Settings page messages (PrivSight's own pages only) ─────
  function fromExtensionPage(sender) {
    return Boolean(sender && sender.id === chrome.runtime.id && typeof sender.url === 'string'
      && sender.url.startsWith(chrome.runtime.getURL('')));
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message && message.type;
    if (typeof type !== 'string' || !type.startsWith('GOOGLE_')) return false;
    if (!fromExtensionPage(sender)) {
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    (async () => {
      switch (type) {
        case 'GOOGLE_STATUS': return { ok: true, ...(await status()) };
        case 'GOOGLE_CONNECT': return connect();
        case 'GOOGLE_DISCONNECT': return disconnect();
        default: return { ok: false };
      }
    })()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: 'failed' }));
    return true;
  });
})(self);
