/**
 * PrivSight — Google sign-in + Calendar (background/google.js)
 *
 * Sign-in uses chrome.identity.launchWebAuthFlow with a "Web application"
 * OAuth client (manifest "oauth2.client_id") and the extension's own redirect
 * URL, https://<extension-id>.chromiumapp.org/ (chrome.identity.getRedirectURL()).
 * It works with any Google account, not only the one signed into Chrome.
 *
 * The access token is kept in chrome.storage.session only: RAM, gone when
 * Chrome closes, not readable by web pages or content scripts. It is used only
 * here, in the background worker, and is never sent to a page, the island, the
 * PrivSight backend or the AI. When it expires (about 1 hour) a new one is
 * fetched silently (prompt=none) while the user still has a Google session.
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

  const FLAG_KEY = 'privsightGoogle';         // storage.local: { connected, at } -- no token
  const TOKEN_KEY = 'privsightGoogleToken';   // storage.session (RAM only): { token, expiresAt, scopes }
  const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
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

  // ── Tokens (session storage, RAM only) ──────────────────────
  /** OAuth error / chrome.identity message -> short code for the UI. */
  function errorCode(message) {
    const m = String(message || '').toLowerCase();
    if (/redirect_uri|invalid_client|unauthorized_client|client id|could not be loaded/.test(m)) return 'not_configured';
    if (/interaction required|interaction_required|login_required|consent_required/.test(m)) return 'needs_interaction';
    if (/did not approve|access_denied|denied|cancel|closed|not granted/.test(m)) return 'cancelled';
    return 'failed';
  }

  function launch(url, interactive) {
    return new Promise((resolve) => {
      if (!chrome.identity?.launchWebAuthFlow) { resolve({ error: 'unsupported' }); return; }
      try {
        chrome.identity.launchWebAuthFlow({ url, interactive: Boolean(interactive) }, (responseUrl) => {
          const err = chrome.runtime.lastError;
          if (err || !responseUrl) { resolve({ error: errorCode(err?.message), detail: err?.message }); return; }
          resolve({ url: responseUrl });
        });
      } catch (e) {
        resolve({ error: 'failed', detail: e?.message });
      }
    });
  }

  /** Runs Google's sign-in (interactive) or a silent renewal (prompt=none). */
  async function requestToken(interactive) {
    const redirect = chrome.identity.getRedirectURL();
    const state = crypto.randomUUID();
    const params = new URLSearchParams({
      client_id: oauth().client_id,
      response_type: 'token',
      redirect_uri: redirect,
      scope: scopes().join(' '),
      state,
      include_granted_scopes: 'true',
      prompt: interactive ? 'consent' : 'none',
    });
    const res = await launch(`${AUTH}?${params}`, interactive);
    if (res.error) return res;
    let p;
    try {
      const back = new URL(res.url);
      if (!back.href.startsWith(redirect)) return { error: 'failed' };
      p = new URLSearchParams(back.hash.slice(1) || back.search.slice(1));
    } catch (_) {
      return { error: 'failed' };
    }
    if (p.get('state') !== state) return { error: 'failed' };   // not the answer to this request
    if (p.get('error')) return { error: errorCode(p.get('error')) };
    const token = p.get('access_token');
    if (!token) return { error: 'failed' };
    const grantedScopes = String(p.get('scope') || '').split(/\s+/).filter(Boolean);
    const expiresAt = Date.now() + (Number(p.get('expires_in')) || 3600) * 1000;
    await chrome.storage.session.set({ [TOKEN_KEY]: { token, expiresAt, scopes: grantedScopes } });
    return { token, grantedScopes };
  }

  async function cachedToken() {
    try {
      const items = await chrome.storage.session.get(TOKEN_KEY);
      const t = items[TOKEN_KEY];
      return t && t.token && Number(t.expiresAt) - 60 * 1000 > Date.now() ? t : null;
    } catch (_) {
      return null;
    }
  }

  async function isFlagged() {
    const items = await chrome.storage.local.get(FLAG_KEY);
    return Boolean(items[FLAG_KEY]?.connected);
  }

  /** A usable token: cached, or renewed silently; `interactive` opens Google's sign-in. */
  async function getAuthToken(interactive) {
    if (!interactive) {
      const cached = await cachedToken();
      if (cached) return { token: cached.token, grantedScopes: cached.scopes };
      if (!(await isFlagged())) return { error: 'not_connected' };
    }
    return requestToken(interactive);
  }

  async function dropToken(token) {
    try {
      const items = await chrome.storage.session.get(TOKEN_KEY);
      if (!token || items[TOKEN_KEY]?.token === token) await chrome.storage.session.remove(TOKEN_KEY);
    } catch (_) {}
  }

  async function setFlag(connected) {
    if (connected) await chrome.storage.local.set({ [FLAG_KEY]: { connected: true, at: Date.now() } });
    else await chrome.storage.local.remove(FLAG_KEY);
  }

  // ── Public API ──────────────────────────────────────────────
  async function status() {
    if (!configured()) return { configured: false, connected: false };
    if (!(await isFlagged())) return { configured: true, connected: false };
    const t = await getAuthToken(false);
    return { configured: true, connected: Boolean(t.token) };
  }

  /**
   * Cheap check for the agent: set up and connected once (no token needed).
   * The token is renewed only when a calendar action actually runs; if that
   * fails, the island offers to connect again.
   */
  async function isConnected() {
    return configured() && (await isFlagged());
  }

  async function connect() {
    if (!configured()) return { ok: false, error: 'not_configured' };
    const t = await requestToken(true);
    if (!t.token) return { ok: false, error: t.error || 'failed' };
    // Google lets people untick permissions on the consent screen
    const missing = scopes().filter((s) => !t.grantedScopes.includes(s));
    if (missing.length) {
      await dropToken(t.token);
      return { ok: false, error: 'missing_scopes', missing };
    }
    await setFlag(true);
    return { ok: true };
  }

  async function disconnect() {
    const cached = await cachedToken();
    if (cached) {
      try {
        await fetch(REVOKE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `token=${encodeURIComponent(cached.token)}`,
        });
      } catch (_) { /* offline: the local token is still dropped */ }
    }
    await dropToken(null);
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

  global.PrivSightGoogle = Object.freeze({ status, isConnected, connect, disconnect, freeBusy, createEvent, describeRange, configured });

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
