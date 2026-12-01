/**
 * PrivSight Session Log (dashboard/session.js)
 *
 * session.html?id=<sessionId> — everything one agent session exchanged with
 * the backend, step by step:
 *  - the exact request payload sent (screenshot base64 shown as an image)
 *  - the backend's response
 *  - the redacted screenshot captured on that step, marked "Sent" or
 *    "Kept on device" (screenshots only go out on request_screenshot)
 *
 * Data: PrivSightTrace (IndexedDB) for exchanges + screenshots, and the
 * 'privsight-history' record for the session summary. Updates live while the
 * session is still running in the side panel.
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'privsight-history';
  const PREF_THEME = 'privsight-dashboard-theme';

  const TYPE_LABELS = {
    profile: 'Profile values', aadhaar: 'Aadhaar', pan: 'PAN', indianPassport: 'Passport',
    ssn: 'SSN', vehicleRegistration: 'Vehicle reg.', creditCard: 'Card number', ifsc: 'IFSC',
    email: 'Email', phone: 'Phone', password: 'Password', apiKey: 'API key / secret',
    jwt: 'JWT', bearer: 'Bearer token', username: 'Username', entity: 'Name / org / place',
  };
  const STATUS_LABELS = {
    completed: 'Completed', failed: 'Failed', error: 'Error', stopped: 'Stopped',
    limit: 'Step limit', interrupted: 'Interrupted', incomplete: 'Ended', running: 'Running',
  };
  const KIND_LABELS = {
    start: 'Start', step: 'Step', screenshot: 'Screenshot', page_text: 'Page text', stop: 'Stop',
  };

  const $ = (id) => document.getElementById(id);
  const sessionId = new URLSearchParams(location.search).get('id') || '';

  let record = null;        // history record (null while the session is running)
  let trace = { exchanges: [], screenshots: [] };
  let filter = 'all';
  let expandAll = false;
  let objectUrls = [];
  const openPanels = new Set(); // "<exchangeId>:req" / ":res" kept open across live re-renders

  // ══════════════════════════════════════════════════════════════
  // DATA
  // ══════════════════════════════════════════════════════════════
  function loadHistory() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [STORAGE_KEY]: [] }, (r) => resolve(Array.isArray(r[STORAGE_KEY]) ? r[STORAGE_KEY] : []));
    });
  }

  async function load() {
    const [history, t] = await Promise.all([
      loadHistory(),
      PrivSightTrace.getSession(sessionId).catch(() => ({ exchanges: [], screenshots: [] })),
    ]);
    record = history.find((r) => String(r.sessionId) === sessionId) || null;
    trace = t;
  }

  /** Groups exchanges and screenshots by agent step. */
  function buildSteps() {
    const map = new Map();
    const get = (step) => {
      if (!map.has(step)) map.set(step, { step, shot: null, exchanges: [] });
      return map.get(step);
    };
    trace.screenshots.forEach((s) => { get(s.step).shot = s; });
    trace.exchanges.forEach((x) => { get(Number.isFinite(x.step) ? x.step : -1).exchanges.push(x); });
    return [...map.values()].sort((a, b) => a.step - b.step);
  }

  // ══════════════════════════════════════════════════════════════
  // RENDER
  // ══════════════════════════════════════════════════════════════
  function render() {
    objectUrls.forEach((u) => URL.revokeObjectURL(u));
    objectUrls = [];

    const status = record ? String(record.status || 'completed') : (trace.exchanges.length ? 'running' : null);
    const hasTrace = trace.exchanges.length > 0 || trace.screenshots.length > 0;
    const firstX = trace.exchanges[0];
    const task = record?.prompt || firstX?.request?.task || '';
    const startTs = record ? Date.parse(record.timestamp) : (firstX?.ts || trace.screenshots[0]?.ts);

    document.title = `PrivSight — ${task ? truncate(task, 50) : 'Session log'}`;
    $('ss-title').textContent = task || (hasTrace || record ? 'Untitled task' : 'Session not found');

    const meta = $('ss-meta');
    meta.replaceChildren();
    if (status) meta.append(h('span', { className: `db-status db-status--${status}` }, STATUS_LABELS[status] || status));
    const domain = record?.domain || hostOf(firstX?.request?.snapshot?.url);
    if (domain) meta.append(h('span', {}, domain));
    if (startTs) meta.append(h('span', {}, fmtDateTime(startTs)));
    if (record?.durationMs != null) meta.append(h('span', {}, `took ${fmtDuration(record.durationMs)}`));
    if (record?.steps != null) meta.append(h('span', {}, `${record.steps} step${record.steps === 1 ? '' : 's'}`));
    meta.append(h('span', { className: 'ss-mono', title: 'Session ID' }, sessionId.slice(0, 8)));

    $('ss-live').hidden = status !== 'running';

    // KPIs
    const sent = trace.exchanges.filter((x) => x.kind !== 'stop');
    const bytes = sent.reduce((n, x) => n + (x.requestBytes || 0), 0);
    const shotsSent = trace.screenshots.filter((s) => s.sent).length;
    $('ss-kpi-req').textContent = fmtNum(sent.length);
    $('ss-kpi-req-foot').textContent = sent.length ? `${fmtBytes(bytes)} total over the WebSocket` : 'Nothing sent';
    $('ss-kpi-shots').textContent = fmtNum(trace.screenshots.length);
    $('ss-kpi-sent').textContent = fmtNum(shotsSent);
    $('ss-kpi-sent-foot').textContent = trace.screenshots.length
      ? `${fmtNum(trace.screenshots.length - shotsSent)} never left this device`
      : 'Only when the agent asks';
    const lastRed = [...trace.exchanges].reverse().find((x) => x.redaction)?.redaction;
    const redacted = record ? (record.sensitiveRecognized ?? 0) : (lastRed?.sessionTotal ?? 0);
    $('ss-kpi-red').textContent = fmtNum(redacted);
    $('ss-kpi-red-foot').textContent = record && !record.uniqueCounting && redacted > 0
      ? 'Counted per capture (older session)'
      : 'Distinct values masked locally';

    $('ss-export-btn').disabled = !hasTrace && !record;
    $('ss-delete-btn').disabled = !hasTrace && !record;

    // Steps
    const steps = buildSteps().filter((s) => filter === 'all' || s.shot?.sent);
    const list = $('ss-steps');
    list.replaceChildren(...steps.map(renderStep));

    const empty = $('ss-empty');
    empty.hidden = steps.length > 0;
    if (!hasTrace) {
      $('ss-empty-title').textContent = record ? 'No request log for this session' : 'Session not found';
      $('ss-empty-sub').textContent = record
        ? 'It was recorded before request logging was added, or its log was deleted.'
        : 'It may have been deleted. Go back to the dashboard to pick another session.';
    } else if (!steps.length) {
      $('ss-empty-title').textContent = 'No screenshots were sent in this session';
      $('ss-empty-sub').textContent = 'Every screenshot stayed on this device. Switch to "All steps" to see them.';
    }
  }

  function renderStep(group) {
    const { step, shot, exchanges } = group;
    const li = h('li', { className: 'ss-step' });

    const head = h('div', { className: 'ss-step__head' },
      h('span', { className: 'ss-step__num' }, step >= 0 ? `Step ${step + 1}` : 'Session'),
      shot?.title || shot?.url ? h('span', { className: 'ss-step__page', title: shot.url || '' }, shot.title || shot.url) : null,
      exchanges[0] ? h('span', { className: 'ss-step__time' }, fmtTime(exchanges[0].ts)) : null);

    const body = h('div', { className: `ss-step__body${shot ? '' : ' ss-step__body--noshot'}` });
    if (shot) body.append(renderShot(shot, step));
    body.append(h('div', { className: 'ss-xlist' }, ...exchanges.map(renderExchange)));
    li.append(head, body);
    return li;
  }

  function renderShot(shot, step) {
    const url = URL.createObjectURL(shot.blob);
    objectUrls.push(url);
    const img = h('img', { src: url, alt: `Redacted screenshot, step ${step + 1}`, loading: 'lazy' });
    const btn = h('button', { className: 'ss-shot__img', title: 'View full size' }, img);
    btn.addEventListener('click', () => openLightbox(url, step, shot));
    return h('figure', { className: `ss-shot${shot.sent ? ' is-sent' : ''}` },
      btn,
      h('figcaption', {},
        h('span', { className: `ss-badge ${shot.sent ? 'ss-badge--sent' : 'ss-badge--local'}` },
          shot.sent ? '↑ Sent to backend' : '● Kept on device'),
        h('span', { className: 'ss-shot__size' }, fmtBytes(shot.bytes)),
        shot.sent && shot.sentAt ? h('span', { className: 'ss-shot__size' }, `at ${fmtTime(shot.sentAt)}`) : null),
      shot.timing ? renderTiming(shot.timing) : null);
  }

  /** Where this step's time went, measured in the side panel. */
  function renderTiming(t) {
    const parts = [
      ['Capture + redact', t.captureMs],
      ['Agent (backend)', t.agentMs],
      ['Action + settle', t.actionMs],
    ].filter(([, ms]) => Number.isFinite(ms));
    return h('div', { className: 'ss-timing', title: 'Time spent in each phase of this step' },
      ...parts.map(([label, ms]) => h('span', {}, `${label} `, h('b', {}, fmtMs(ms)))),
      Number.isFinite(t.totalMs) ? h('span', { className: 'ss-timing__total' }, 'Step ', h('b', {}, fmtMs(t.totalMs))) : null);
  }

  function renderExchange(x) {
    const req = x.request || {};
    const kind = x.kind || req.type || 'unknown';
    const card = h('article', { className: `ss-x ss-x--${kind}${x.error ? ' is-error' : ''}` });

    // Head: what was sent, size, latency
    card.append(h('header', { className: 'ss-x__head' },
      h('span', { className: `ss-kind ss-kind--${kind}` }, KIND_LABELS[kind] || kind),
      h('span', { className: 'ss-x__dir' }, '→ sent'),
      h('span', { className: 'ss-x__stat' }, fmtTime(x.ts)),
      x.requestBytes ? h('span', { className: 'ss-x__stat' }, fmtBytes(x.requestBytes)) : null,
      kind !== 'stop' && x.latencyMs != null ? h('span', { className: 'ss-x__stat' }, `${fmtMs(x.latencyMs)} reply`) : null));

    // What the payload carried, in plain words
    const facts = requestFacts(req, kind, x);
    if (facts.length) card.append(h('ul', { className: 'ss-facts' }, ...facts.map((f) => h('li', {}, f))));

    // Redaction on this step
    if (x.redaction) {
      const on = Object.entries(x.redaction.onPage || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
      card.append(h('div', { className: 'ss-red' },
        h('span', { className: 'ss-red__lbl' }, on.length
          ? `Masked before sending · ${fmtNum(x.redaction.newItems || 0)} new item${x.redaction.newItems === 1 ? '' : 's'} this step`
          : 'Nothing sensitive on this page'),
        ...on.map(([t, n]) => h('span', { className: 'db-chip' }, TYPE_LABELS[t] || t, h('b', {}, fmtNum(n))))));
    }

    // Response line
    if (kind !== 'stop') {
      card.append(h('div', { className: 'ss-x__resp' },
        h('span', { className: 'ss-x__dir' }, x.error ? '✕ failed' : '← received'),
        h('span', {}, x.error ? x.error : responseSummary(x.response))));
    }

    // Raw payloads
    card.append(payloadBlock(`${x.id}:req`, 'Request payload (exactly what was sent)', x.request));
    if (kind !== 'stop' && x.response) card.append(payloadBlock(`${x.id}:res`, 'Response from backend', x.response));
    return card;
  }

  function requestFacts(req, kind, x) {
    const facts = [];
    const snap = req.snapshot;
    if (snap) {
      const els = Array.isArray(snap.elements) ? snap.elements : [];
      const red = els.filter((e) => e.redacted).length;
      facts.push(`${fmtNum(els.length)} page element${els.length === 1 ? '' : 's'}${red ? ` (${red} with masked text)` : ''}`);
      if (Array.isArray(snap.changed_since_last_step) && kind === 'step') facts.push(`${snap.changed_since_last_step.length} changed since last step`);
      if (snap.url) facts.push(h('span', { className: 'ss-mono', title: snap.url }, truncate(snap.url, 70)));
      facts.push(kind === 'screenshot'
        ? h('b', { className: 'ss-fact--sent' }, 'Includes the redacted screenshot')
        : 'No image attached');
    }
    if (kind === 'page_text') {
      const text = String(req.page_text || '');
      const masks = (text.match(/\[REDACTED\]/g) || []).length;
      facts.push(`${fmtNum(text.length)} characters of visible page text`);
      facts.push(`${fmtNum(masks)} [REDACTED] mask${masks === 1 ? '' : 's'}`);
    }
    if (kind === 'stop') facts.push('Tells the backend to end the session');
    if (x.error) facts.push(h('b', { className: 'ss-fact--err' }, 'No reply received'));
    return facts;
  }

  function responseSummary(res) {
    if (!res || typeof res !== 'object') return 'No response body';
    const a = res.action || {};
    const type = String(a.type || res.status || 'response');
    const bits = [type];
    if (a.target_id != null) bits.push(`#${a.target_id}`);
    if (a.url) bits.push(a.url);
    if (a.text && type === 'type_text') bits.push(`"${truncate(String(a.text), 40)}"`);
    const why = a.reason || a.reasoning || a.summary || res.summary || a.message || a.question;
    return why ? `${bits.join(' ')} — ${truncate(String(why), 160)}` : bits.join(' ');
  }

  function payloadBlock(key, label, obj) {
    const json = JSON.stringify(obj, null, 2) ?? 'null';
    const details = h('details', { className: 'ss-payload' });
    details.open = expandAll || openPanels.has(key);
    details.addEventListener('toggle', () => {
      if (details.open) openPanels.add(key); else openPanels.delete(key);
    });
    const copy = h('button', { className: 'db-btn db-btn--ghost db-btn--sm ss-copy', type: 'button' }, 'Copy');
    copy.addEventListener('click', async (e) => {
      e.preventDefault();
      try { await navigator.clipboard.writeText(json); toast('Copied JSON'); } catch { toast('Copy failed'); }
    });
    const masks = (json.match(/\[REDACTED\]/g) || []).length;
    details.append(
      h('summary', {},
        h('span', {}, label),
        h('span', { className: 'ss-payload__meta' }, `${fmtBytes(json.length)}${masks ? ` · ${masks} masked` : ''}`),
        copy),
      highlightJson(json));
    return details;
  }

  /** Pretty JSON with keys, strings, numbers and [REDACTED] masks highlighted. */
  function highlightJson(json) {
    const pre = h('pre', { className: 'ss-json' });
    const esc = json.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    pre.innerHTML = esc.replace(
      /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      (m, str, colon) => {
        let cls = 'n';
        if (str) cls = colon ? 'k' : 's';
        else if (/true|false/.test(m)) cls = 'b';
        else if (m === 'null') cls = 'z';
        const body = cls === 's' ? m.replace(/\[REDACTED\]/g, '<mark>[REDACTED]</mark>') : m;
        return `<span class="j-${cls}">${body}</span>`;
      });
    return pre;
  }

  // ══════════════════════════════════════════════════════════════
  // LIGHTBOX
  // ══════════════════════════════════════════════════════════════
  function openLightbox(url, step, shot) {
    $('ss-lightbox-img').src = url;
    $('ss-lightbox-img').alt = `Redacted screenshot, step ${step + 1}`;
    $('ss-lightbox-cap').textContent = `Step ${step + 1} · ${shot.sent ? 'Sent to backend' : 'Kept on device, never sent'} · ${fmtBytes(shot.bytes)}`;
    $('ss-lightbox').hidden = false;
    $('ss-lightbox-close').focus();
  }
  function closeLightbox() { $('ss-lightbox').hidden = true; }

  // ══════════════════════════════════════════════════════════════
  // EXPORT / DELETE
  // ══════════════════════════════════════════════════════════════
  function exportJson() {
    const out = {
      exportedAt: new Date().toISOString(),
      sessionId,
      session: record,
      exchanges: trace.exchanges,
      screenshots: trace.screenshots.map(({ blob, ...rest }) => rest),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
    const a = h('a', { href: url, download: `privsight-session-${sessionId.slice(0, 8)}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function askDelete() {
    const n = trace.exchanges.length;
    const m = trace.screenshots.length;
    $('ss-modal-body').textContent = `This permanently removes the session record, ${fmtNum(n)} logged request${n === 1 ? '' : 's'} and ${fmtNum(m)} screenshot${m === 1 ? '' : 's'} from this device.`;
    $('ss-modal').hidden = false;
    $('ss-modal-cancel').focus();
  }

  async function confirmDelete() {
    $('ss-modal').hidden = true;
    try { await PrivSightTrace.deleteSession(sessionId); } catch (err) { console.warn('[PrivSight] Trace delete failed:', err); }
    const history = await loadHistory();
    await new Promise((resolve) => chrome.storage.local.set({
      [STORAGE_KEY]: history.filter((r) => String(r.sessionId) !== sessionId),
    }, resolve));
    try {
      const list = JSON.parse(localStorage.getItem('agentSessions') || '[]');
      if (Array.isArray(list)) {
        localStorage.setItem('agentSessions', JSON.stringify(list.filter((x) => x.id !== sessionId && x.metadata?.id !== sessionId)));
      }
    } catch { /* ignore */ }
    location.href = 'dashboard.html';
  }

  // ══════════════════════════════════════════════════════════════
  // HELPERS
  // ══════════════════════════════════════════════════════════════
  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === 'className') node.className = v;
      else if (k in node && !k.includes('-')) node[k] = v;
      else node.setAttribute(k, v);
    });
    children.forEach((c) => { if (c != null) node.append(c); });
    return node;
  }

  let toastTimer = null;
  function toast(msg) {
    $('ss-toast-msg').textContent = msg;
    $('ss-toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('ss-toast').hidden = true; }, 2200);
  }

  const fmtNum = (n) => Number(n || 0).toLocaleString();
  const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  function hostOf(u) { try { return new URL(u).hostname; } catch { return ''; } }
  function fmtBytes(b) {
    if (!b) return '0 B';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB`;
    return `${(b / 1048576).toFixed(1)} MB`;
  }
  const fmtMs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
  function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const fmtDateTime = (t) => new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  // ══════════════════════════════════════════════════════════════
  // INIT
  // ══════════════════════════════════════════════════════════════
  async function refresh() {
    await load();
    render();
  }

  async function init() {
    const saved = (() => { try { return localStorage.getItem(PREF_THEME); } catch { return null; } })();
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
    $('ss-theme-btn').addEventListener('click', () => {
      const dark = (document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
      const next = dark ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem(PREF_THEME, next); } catch { /* ignore */ }
    });

    $('ss-filter').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-filter]');
      if (!btn) return;
      filter = btn.dataset.filter;
      $('ss-filter').querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
      render();
    });
    $('ss-expand-btn').addEventListener('click', () => {
      expandAll = !expandAll;
      if (!expandAll) openPanels.clear();
      $('ss-expand-btn').textContent = expandAll ? 'Collapse all payloads' : 'Expand all payloads';
      render();
    });
    $('ss-export-btn').addEventListener('click', exportJson);
    $('ss-delete-btn').addEventListener('click', askDelete);
    $('ss-modal-cancel').addEventListener('click', () => { $('ss-modal').hidden = true; });
    $('ss-modal-confirm').addEventListener('click', confirmDelete);
    $('ss-modal').addEventListener('click', (e) => { if (e.target === $('ss-modal')) $('ss-modal').hidden = true; });
    $('ss-lightbox-close').addEventListener('click', closeLightbox);
    $('ss-lightbox').addEventListener('click', (e) => { if (e.target === $('ss-lightbox')) closeLightbox(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('ss-lightbox').hidden) closeLightbox();
      else if (!$('ss-modal').hidden) $('ss-modal').hidden = true;
    });

    if (!sessionId) {
      $('ss-title').textContent = 'No session selected';
      render();
      return;
    }
    await refresh();

    // Live: the side panel broadcasts each write; coalesce bursts
    let pending = 0;
    const schedule = () => { clearTimeout(pending); pending = setTimeout(refresh, 250); };
    PrivSightTrace.subscribe((msg) => {
      if (!msg.sessionId || msg.sessionId === sessionId) schedule();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[STORAGE_KEY]) schedule();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
