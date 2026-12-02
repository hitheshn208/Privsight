/**
 * Google sign-in + Calendar (background/google.js) against a fake chrome.identity
 * and fetch. Checks: only busy times come out of free/busy (never titles),
 * 401 retry, missing permissions, disconnect revokes, the token never reaches
 * storage / messages / the backend payload, and only PrivSight's own pages
 * can connect or disconnect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = 'ext-id';
const SCOPES = ['https://www.googleapis.com/auth/calendar.freebusy', 'https://www.googleapis.com/auth/calendar.events.owned'];
const TOKEN = 'ya29.SECRET-TOKEN';

function load({ clientId = 'abc123.apps.googleusercontent.com', granted = SCOPES, tokens = [TOKEN, 'ya29.SECOND'], responses = [], forgeState = false } = {}) {
  const local = {};
  const session = {};
  const listeners = [];
  const calls = { fetch: [], cleared: 0, interactive: [], authUrls: [] };
  const tokenQueue = [...tokens];
  const REDIRECT = `https://${EXT}.chromiumapp.org/`;
  const area = (data) => ({
    async get(k) { return k in data ? { [k]: structuredClone(data[k]) } : {}; },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(k) { delete data[k]; },
  });
  const chrome = {
    runtime: {
      id: EXT,
      lastError: null,
      getURL: (p) => `chrome-extension://${EXT}/${p}`,
      getManifest: () => ({ oauth2: { client_id: clientId, scopes: SCOPES } }),
      onMessage: { addListener: (fn) => listeners.push(fn) },
    },
    storage: { local: area(local), session: area(session) },
    identity: {
      getRedirectURL: () => REDIRECT,
      launchWebAuthFlow({ url, interactive }, cb) {
        const u = new URL(url);
        calls.interactive.push(interactive);
        calls.authUrls.push(u);
        const next = tokenQueue.shift();
        if (!next) { chrome.runtime.lastError = { message: 'User interaction required.' }; cb(undefined); chrome.runtime.lastError = null; return; }
        const state = forgeState ? 'someone-else' : u.searchParams.get('state');
        cb(`${REDIRECT}#access_token=${next}&token_type=Bearer&expires_in=3599&scope=${encodeURIComponent(granted.join(' '))}&state=${state}`);
      },
      clearAllCachedAuthTokens(cb) { calls.cleared += 1; cb(); },
    },
  };
  const queue = [...responses];
  const fetch = async (url, init = {}) => {
    calls.fetch.push({ url, init });
    const r = queue.shift() || { status: 200, body: {} };
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  };
  const sandbox = { chrome, fetch, console, URL, URLSearchParams, Intl, Date, JSON, Promise, Math, structuredClone, encodeURIComponent, setTimeout, crypto: globalThis.crypto };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(ROOT, 'background/google.js'), 'utf8'), sandbox);

  const message = (msg, sender) => new Promise((resolve) => {
    let async = false;
    for (const fn of listeners) if (fn(msg, sender, resolve) === true) async = true;
    if (!async) setTimeout(() => resolve(undefined), 0);
  });
  return {
    G: sandbox.PrivSightGoogle, local, session, calls,
    fromPage: (msg) => message(msg, { id: EXT, url: `chrome-extension://${EXT}/profile/profile.html` }),
    fromSite: (msg) => message(msg, { id: EXT, url: 'https://evil.example/', tab: { id: 3 }, frameId: 0 }),
  };
}

test('not configured until a real client id is in the manifest', async () => {
  const g = load({ clientId: 'PASTE_YOUR_CLIENT_ID.apps.googleusercontent.com' });
  assert.deepEqual({ ...(await g.G.status()) }, { configured: false, connected: false });
  assert.equal((await g.G.connect()).error, 'not_configured');
  assert.equal(g.calls.interactive.length, 0, 'no sign-in attempted');
});

test('connect: Google sign-in via the extension redirect URL; token only in session (RAM) storage', async () => {
  const g = load();
  assert.equal((await g.G.status()).connected, false);
  assert.equal(g.calls.interactive.length, 0, 'status never opens a sign-in window when not connected');
  assert.equal((await g.G.connect()).ok, true);
  assert.deepEqual(g.calls.interactive, [true]);
  const auth = g.calls.authUrls[0];
  assert.equal(auth.origin + auth.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.searchParams.get('redirect_uri'), `https://${EXT}.chromiumapp.org/`);
  assert.equal(auth.searchParams.get('response_type'), 'token');
  assert.equal(auth.searchParams.get('scope'), SCOPES.join(' '));
  assert.ok(auth.searchParams.get('state'));
  assert.equal((await g.G.status()).connected, true);
  assert.ok(!JSON.stringify(g.local).includes('ya29'), 'token never in persistent storage');
  assert.equal(g.session.privsightGoogleToken.token, TOKEN);
});

test('connect: a reply that is not the answer to our request is rejected', async () => {
  const g = load({ forgeState: true });
  const res = await g.G.connect();
  assert.equal(res.ok, false);
  assert.equal(g.session.privsightGoogleToken, undefined);
  assert.equal(g.local.privsightGoogle, undefined);
});

test('connect: an unticked permission is reported and the token dropped', async () => {
  const g = load({ granted: [SCOPES[0]] });
  const res = await g.G.connect();
  assert.equal(res.error, 'missing_scopes');
  assert.deepEqual([...res.missing], [SCOPES[1]]);
  assert.equal(g.session.privsightGoogleToken, undefined);
  assert.equal(g.local.privsightGoogle, undefined);
});

test('expired token is renewed silently (prompt=none), no window', async () => {
  const g = load({ responses: [{ status: 200, body: { calendars: { primary: { busy: [] } } } }] });
  await g.G.connect();
  g.session.privsightGoogleToken.expiresAt = Date.now() - 1000;
  const res = await g.G.freeBusy('2026-12-05', '2026-12-05', 'Asia/Kolkata');
  assert.equal(res.ok, true);
  assert.deepEqual(g.calls.interactive, [true, false]);
  assert.equal(g.calls.authUrls[1].searchParams.get('prompt'), 'none');
  assert.equal(g.calls.fetch[0].init.headers.Authorization, 'Bearer ya29.SECOND');
});

test('free/busy: only times come out, never titles or attendees', async () => {
  const g = load({
    responses: [{
      status: 200,
      body: { calendars: { primary: { busy: [
        { start: '2026-12-05T04:30:00Z', end: '2026-12-05T06:30:00Z', summary: 'Therapy with Dr Rao', attendees: ['rao@clinic.in'] },
      ] } }, items: [{ summary: 'Secret project' }] },
    }],
  });
  await g.G.connect();
  const res = await g.G.freeBusy('2026-12-05', '2026-12-05', 'Asia/Kolkata');
  assert.equal(res.ok, true);
  assert.match(res.text, /10:00–12:00/);
  assert.match(res.text, /Asia\/Kolkata/);
  for (const secret of ['Therapy', 'Dr Rao', 'rao@clinic.in', 'Secret project']) assert.ok(!res.text.includes(secret));
  assert.ok(!JSON.stringify([...res.busy]).includes('Therapy'));
  const req = g.calls.fetch[0];
  assert.match(req.url, /\/calendar\/v3\/freeBusy$/);
  assert.equal(req.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(req.init.body).items, [{ id: 'primary' }]);
});

test('free/busy: bad and too-long ranges never call Google', async () => {
  const g = load();
  await g.G.connect();
  assert.equal((await g.G.freeBusy('tomorrow', '2026-12-05', 'Asia/Kolkata')).error, 'bad_range');
  assert.equal((await g.G.freeBusy('2026-12-01', '2027-02-01', 'Asia/Kolkata')).error, 'range_too_long');
  assert.equal(g.calls.fetch.length, 0);
});

test('401: drops the cached token and retries once with a fresh one', async () => {
  const g = load({ responses: [{ status: 401 }, { status: 200, body: { calendars: { primary: { busy: [] } } } }] });
  await g.G.connect();
  const res = await g.G.freeBusy('2026-12-05', '2026-12-06', 'Asia/Kolkata');
  assert.equal(res.ok, true);
  assert.equal(g.calls.fetch[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(g.calls.fetch[1].init.headers.Authorization, 'Bearer ya29.SECOND');
  assert.match(res.text, /free all day/);
});

test('create event: sends the event, keeps only a Google Calendar link', async () => {
  const g = load({ responses: [
    { status: 200, body: { htmlLink: 'https://www.google.com/calendar/event?eid=abc' } },
    { status: 200, body: { htmlLink: 'javascript:alert(1)' } },
  ] });
  await g.G.connect();
  const ev = { title: 'Haircut', start: '2026-12-05T16:00:00+05:30', end: '2026-12-05T16:30:00+05:30', location: 'MG Road' };
  const res = await g.G.createEvent(ev, 'Asia/Kolkata');
  assert.equal(res.htmlLink, 'https://www.google.com/calendar/event?eid=abc');
  const body = JSON.parse(g.calls.fetch[0].init.body);
  assert.equal(body.summary, 'Haircut');
  assert.equal(body.location, 'MG Road');
  assert.equal(body.start.timeZone, 'Asia/Kolkata');
  assert.match(g.calls.fetch[0].url, /\/calendars\/primary\/events$/);
  assert.equal((await g.G.createEvent(ev, 'Asia/Kolkata')).htmlLink, null, 'odd links are dropped');
  assert.equal((await g.G.createEvent({ ...ev, end: ev.start }, 'Asia/Kolkata')).error, 'bad_event');
});

test('disconnect revokes the token and clears everything', async () => {
  const g = load();
  await g.G.connect();
  await g.G.disconnect();
  const revoke = g.calls.fetch.find((c) => c.url.includes('oauth2.googleapis.com/revoke'));
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.init.body).get('token'), TOKEN);
  assert.equal(g.calls.cleared, 1);
  assert.equal(g.local.privsightGoogle, undefined);
  assert.equal(g.session.privsightGoogleToken, undefined);
  assert.equal((await g.G.status()).connected, false);
});

test('only PrivSight pages may connect/disconnect; no reply ever carries the token', async () => {
  const g = load();
  for (const type of ['GOOGLE_STATUS', 'GOOGLE_CONNECT', 'GOOGLE_DISCONNECT']) {
    const resp = await g.fromSite({ type });
    assert.equal(resp.error, 'forbidden', `${type} from a web page`);
  }
  const replies = [await g.fromPage({ type: 'GOOGLE_CONNECT' }), await g.fromPage({ type: 'GOOGLE_STATUS' })];
  assert.equal(replies[0].ok, true);
  assert.equal(replies[1].connected, true);
  assert.ok(!JSON.stringify(replies).includes('ya29'));
});

test('describeRange: local times in the user time zone', () => {
  const g = load();
  assert.equal(g.G.describeRange('2026-12-05T16:00:00+05:30', '2026-12-05T16:30:00+05:30', 'Asia/Kolkata'), 'Sat 5 Dec, 16:00–16:30');
});

test('backend payload: calendar result goes as tool_result, nothing else', async () => {
  const sent = [];
  class FakeWebSocket {
    constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0); }
    send(body) {
      sent.push(body);
      const req = JSON.parse(body);
      setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ session_id: req.session_id, status: 'running',
        action: { type: 'add_calendar_event', title: 'Haircut', start: '2026-12-05T16:00:00+05:30', end: '2026-12-05T16:30:00+05:30', location: '[ADDRESS_1]', reason: 'x' }, seq: req.seq }) }), 0);
    }
    close() {}
  }
  FakeWebSocket.OPEN = 1;
  const sandbox = { WebSocket: FakeWebSocket, console: { log() {}, warn() {}, error() {}, debug() {} }, setTimeout, clearTimeout, Date, JSON, Promise, Math, URL,
    chrome: { storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } }, runtime: {} } };
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(path.join(ROOT, 'sidepanel/session.js'), 'utf8'), sandbox);
  const client = sandbox.AgentBackendClient;
  const start = await client.postTurn({ sessionId: 's1', taskGoal: 'book a haircut', sanitizedDom: [], step: 0,
    page: { url: 'https://x.com' }, calendarConnected: true, clientNow: '2026-12-02T14:03:00+05:30', timeZone: 'Asia/Kolkata' });
  assert.equal(start.type, 'ADD_CALENDAR_EVENT');
  assert.equal(start.calendar.title, 'Haircut');
  assert.equal(start.calendar.location, '[ADDRESS_1]');
  await client.postTurn({ sessionId: 's1', taskGoal: 'book a haircut', sanitizedDom: [], step: 1, page: { url: 'https://x.com' },
    toolResult: 'event added: Haircut (Sat 5 Dec, 16:00–16:30)', calendarConnected: true });
  const first = JSON.parse(sent[0]);
  const second = JSON.parse(sent[1]);
  assert.equal(first.calendar_connected, true);
  assert.equal(first.time_zone, 'Asia/Kolkata');
  assert.equal(second.tool_result, 'event added: Haircut (Sat 5 Dec, 16:00–16:30)');
  assert.ok(!sent.join('').includes('ya29') && !sent.join('').includes('htmlLink'));
});

test('isConnected: connected once is enough, even when the token has expired', async () => {
  const g = load({ tokens: [TOKEN] });   // no second token: a renewal would fail
  assert.equal(await g.G.isConnected(), false);
  await g.G.connect();
  g.session.privsightGoogleToken.expiresAt = Date.now() - 1000;
  assert.equal(await g.G.isConnected(), true, 'no token fetch needed');
  assert.deepEqual(g.calls.interactive, [true], 'no sign-in window, no renewal attempt');
  const unconfigured = load({ clientId: 'PASTE_YOUR_CLIENT_ID.apps.googleusercontent.com' });
  assert.equal(await unconfigured.G.isConnected(), false);
});
