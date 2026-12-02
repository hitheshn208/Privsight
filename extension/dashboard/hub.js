/**
 * PrivSight Dashboard — sections (dashboard/hub.js)
 *
 * The chat panel on the page stays minimal; everything else lives here:
 *   #overview  privacy analytics (dashboard.js)
 *   #tasks     the running task: status, plan, this task's counts, the chat,
 *              and review-before-sending settings
 *   #logins    saved logins and the vault (profile/profile.html, embedded)
 *   #memory    notes kept between tasks
 *
 * Live state comes from the agent runner (background/agent-runner.js) through
 * the same ISLAND_* messages the chat panel uses. Nothing here holds or shows
 * passwords; the embedded vault page handles those itself.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TABS = ['overview', 'tasks', 'logins', 'google', 'memory'];
  const LABELS = { overview: 'Overview', tasks: 'Tasks', logins: 'Saved logins', google: 'Google Calendar', memory: 'Memory' };
  let tab = 'overview';
  let state = null;

  const send = (message) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (resp) => resolve(chrome.runtime.lastError ? null : resp));
    } catch (_) {
      resolve(null);
    }
  });

  // ── Sections ──
  function show(next) {
    tab = TABS.includes(next) ? next : 'overview';
    document.body.dataset.tab = tab;
    document.querySelectorAll('.hub-panel').forEach((p) => { p.hidden = p.dataset.panel !== tab; });
    document.querySelectorAll('.hub-tab').forEach((a) => a.setAttribute('aria-selected', String(a.dataset.tab === tab)));
    $('hub-crumb').textContent = LABELS[tab];
    document.title = `PrivSight — ${LABELS[tab]}`;
    if (tab === 'logins') loadLogins();
    if (tab === 'tasks' || tab === 'memory') refresh();
    if (tab === 'google') googleRefresh();
    window.scrollTo(0, 0);
  }
  const fromHash = () => location.hash.replace(/^#/, '');
  window.addEventListener('hashchange', () => show(fromHash()));

  // "Open history" on the Tasks page: Overview, scrolled to the session table
  document.querySelectorAll('[data-goto="history"]').forEach((a) => a.addEventListener('click', () => {
    setTimeout(() => document.querySelector('.db-card--history')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }));

  // ── Saved logins: the vault page, loaded the first time it is opened ──
  function loadLogins() {
    const frame = $('hub-logins-frame');
    if (frame.dataset.loaded) return;
    const site = new URLSearchParams(location.search).get('site');
    frame.src = `../profile/profile.html?embed=1${site ? `&site=${encodeURIComponent(site)}` : ''}`;
    frame.dataset.loaded = '1';
    // Grow the frame to its content so the dashboard page scrolls, not a box inside it
    frame.addEventListener('load', () => {
      const doc = frame.contentDocument;
      if (!doc) return;
      const fit = () => { frame.style.height = `${Math.ceil(doc.documentElement.scrollHeight)}px`; };
      new ResizeObserver(fit).observe(doc.body);
      fit();
    });
  }

  // ── Live state ──
  async function refresh() {
    const resp = await send({ type: 'ISLAND_HELLO' });
    if (!resp || !resp.state) return;
    state = resp.state;
    renderTasks();
    renderMemory();
  }
  setInterval(() => { if (!document.hidden && (tab === 'tasks' || tab === 'memory')) refresh(); }, 1200);
  // The Tasks tab shows a dot while a task runs, on every section
  setInterval(async () => {
    if (document.hidden || tab === 'tasks') return;
    const resp = await send({ type: 'ISLAND_HELLO' });
    const phase = resp?.state?.phase;
    $('hub-tab-dot').hidden = !(phase === 'working' || phase === 'ask' || phase === 'review');
  }, 3000);

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

  function phaseOf(s) {
    const last = s.messages[s.messages.length - 1];
    if (s.phase === 'done' && last?.kind === 'error') return ['failed', 'Failed'];
    return ({ working: ['working', 'Working'], ask: ['ask', 'Needs your input'], review: ['review', 'Reviewing'], done: ['done', 'Done'] })[s.phase] || ['idle', 'Ready'];
  }

  function renderTasks() {
    if (!state) return;
    const s = { messages: [], ...state };
    const [phase, label] = phaseOf(s);
    $('hub-phase').dataset.phase = phase;
    $('hub-phase').textContent = label;
    $('hub-tab-dot').hidden = !(phase === 'working' || phase === 'ask' || phase === 'review');
    $('hub-status').textContent = phase === 'working' ? (s.status || 'Working on the page…')
      : phase === 'ask' ? 'Waiting for you in the PrivSight panel'
        : phase === 'review' ? 'Choose what the AI may see, in the PrivSight panel'
          : s.messages.length ? 'Finished' : 'No task running';

    const goal = [...s.messages].reverse().find((m) => m.role === 'user');
    $('hub-goal').textContent = goal ? goal.text : 'No task yet. Open PrivSight on a page and ask it to do something.';
    $('hub-goal').classList.toggle('is-empty', !goal);

    // Plan
    const plan = Array.isArray(s.plan) ? s.plan : [];
    const done = plan.filter((t) => t.status === 'done' || t.status === 'skipped').length;
    $('hub-progress').hidden = !plan.length;
    $('hub-progress-bar').style.width = plan.length ? `${Math.round((done / plan.length) * 100)}%` : '0';
    $('hub-progress-text').textContent = plan.length ? `${done} of ${plan.length} steps` : '';
    $('hub-plan').replaceChildren(...plan.map((t) => {
      const li = el('li', t.status || 'pending');
      const mark = el('i', '', t.status === 'done' ? '✓' : '');
      const text = el('span', 't', t.goal);
      if (t.result && t.status === 'done') text.append(el('span', 'r', t.result));
      li.append(mark, text);
      if (t.tab) li.append(el('span', 'tab', t.tab));
      return li;
    }));
    $('hub-plan-updating').hidden = !s.pendingUpdate;

    // This task's counts
    const st = s.stats || {};
    $('hub-found').textContent = Number(st.found || 0).toLocaleString();
    $('hub-rec').textContent = Number(st.recognized || 0).toLocaleString();
    $('hub-rem').textContent = Number(st.removed || 0).toLocaleString();

    // Conversation (text only)
    const msgs = s.messages.slice(-30);
    $('hub-msgs').replaceChildren(...(msgs.length
      ? msgs.map((m) => el('li', `${m.role}${m.kind === 'error' ? ' error' : m.kind === 'stopped' ? ' stopped' : ''}`, m.text))
      : [el('li', 'empty', 'Nothing yet.')]));

    // Review settings
    $('hub-always').checked = Boolean(s.reviewAlways);
    $('hub-always-sub').textContent = s.reviewAlways
      ? 'On: before every step, PrivSight shows what the AI would see and waits for you to choose. Steps with nothing personal go straight through.'
      : 'Every page and screenshot: you choose what the AI may see before each step is sent, on every site.';
    $('hub-arm').textContent = s.reviewArmed ? 'On' : 'Turn on';
    $('hub-arm').classList.toggle('is-on', Boolean(s.reviewArmed));
    $('hub-arm').disabled = Boolean(s.reviewArmed);
    $('hub-arm-sub').textContent = s.reviewArmed ? 'You will review before the next step is sent.' : 'Also with Alt+R on any page.';
    const sites = Array.isArray(s.reviewSites) ? s.reviewSites : [];
    $('hub-sites').replaceChildren(...(sites.length ? sites.map((host) => {
      const li = el('li', '', host);
      const x = el('button', '', '✕');
      x.type = 'button';
      x.title = `Stop always reviewing on ${host}`;
      x.setAttribute('aria-label', x.title);
      x.addEventListener('click', async () => { await send({ type: 'ISLAND_REVIEW_SITE', host, on: false }); refresh(); });
      li.append(x);
      return li;
    }) : [el('li', 'empty', 'None yet.')]));
  }

  $('hub-arm').addEventListener('click', async () => { await send({ type: 'ISLAND_REVIEW_ARM' }); refresh(); });
  $('hub-always').addEventListener('change', async (e) => {
    await send({ type: 'ISLAND_REVIEW_ALWAYS', on: e.target.checked });
    refresh();
  });
  $('hub-site-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('hub-site-input');
    let host = input.value.trim().toLowerCase();
    try { if (/^https?:\/\//.test(host)) host = new URL(host).hostname; } catch (_) {}
    host = host.replace(/^www\./, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && host !== 'localhost') { input.focus(); input.select(); return; }
    await send({ type: 'ISLAND_REVIEW_SITE', host, on: true });
    input.value = '';
    refresh();
  });

  // ── Memory ──
  function renderMemory() {
    if (!state) return;
    const mem = state.memory || { on: true, items: [] };
    const items = Array.isArray(mem.items) ? mem.items : [];
    $('hub-mem-on').checked = mem.on !== false;
    $('hub-mem-clear').disabled = !items.length;
    $('hub-mem-list').replaceChildren(...(items.length ? items.map((m) => {
      const li = el('li');
      const del = el('button', '', '✕');
      del.type = 'button';
      del.title = 'Forget this';
      del.setAttribute('aria-label', 'Forget this');
      del.addEventListener('click', async () => { await send({ type: 'ISLAND_MEMORY', op: 'remove', id: m.id }); refresh(); });
      li.append(el('span', '', m.text), del);
      return li;
    }) : [el('li', 'empty', mem.on === false ? 'Memory is off.' : 'Nothing remembered yet. Results and preferences from finished tasks show up here.')]));
  }
  $('hub-mem-on').addEventListener('change', async (e) => { await send({ type: 'ISLAND_MEMORY', op: 'toggle', on: e.target.checked }); refresh(); });
  $('hub-mem-clear').addEventListener('click', async () => {
    if (!confirm('Forget everything PrivSight remembered between tasks?')) return;
    await send({ type: 'ISLAND_MEMORY', op: 'clear' });
    refresh();
  });

  // ── Google Calendar (background/google.js: GOOGLE_* messages; the token never reaches this page) ──
  const GOOGLE_ERRORS = {
    not_configured: 'Google rejected the setup. Check the Web application client ID in manifest.json and its redirect URI (see GOOGLE_SETUP.md).',
    needs_interaction: 'Your Google sign-in has expired. Sign in again.',
    cancelled: 'Sign-in was cancelled or blocked. While PrivSight is in testing, only accounts added as test users can sign in.',
    missing_scopes: 'Both permissions are needed (see busy times, add events). Sign in again and keep both ticked.',
    unsupported: 'This browser does not support Google sign-in for extensions.',
  };
  function googleShow(s, since) {
    const { configured, connected } = s;
    $('hub-google-dot').hidden = !connected;
    $('hub-g-connect').hidden = !configured || connected;
    $('hub-g-disconnect').hidden = !connected;
    const pill = $('hub-g-pill');
    if (!configured) {
      pill.dataset.phase = 'failed'; pill.textContent = 'Not set up';
      $('hub-g-title').textContent = 'Google sign-in is not set up';
      $('hub-g-text').textContent = 'Add the OAuth client ID to manifest.json to turn this on. GOOGLE_SETUP.md has the steps.';
      $('hub-g-small').textContent = '';
    } else if (connected) {
      pill.dataset.phase = 'done'; pill.textContent = 'Connected';
      $('hub-g-title').textContent = 'Your calendar is connected';
      $('hub-g-text').textContent = 'The agent can check when you are free and add events you approve.';
      $('hub-g-small').textContent = `${since ? `Connected ${new Date(since).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}. ` : ''}The sign-in renews quietly while you stay signed in to Google.`;
    } else {
      pill.dataset.phase = 'idle'; pill.textContent = 'Not connected';
      $('hub-g-title').textContent = 'Connect your Google Calendar';
      $('hub-g-text').textContent = 'Sign in with any Google account. You choose the permissions on Google’s screen.';
      $('hub-g-small').textContent = 'While PrivSight is in testing, Google may show an “unverified app” notice. Click Continue.';
    }
  }
  async function googleRefresh() {
    const s = await send({ type: 'GOOGLE_STATUS' });
    let since = null;
    try { since = (await chrome.storage.local.get('privsightGoogle')).privsightGoogle?.at || null; } catch (_) {}
    googleShow({ configured: Boolean(s?.configured), connected: Boolean(s?.connected) }, since);
  }
  async function googleAct(type, button) {
    const err = $('hub-g-error');
    err.hidden = true;
    button.disabled = true;
    button.classList.add('is-busy');
    const resp = await send({ type });
    button.disabled = false;
    button.classList.remove('is-busy');
    if (!resp?.ok) { err.textContent = GOOGLE_ERRORS[resp?.error] || 'Something went wrong. Please try again.'; err.hidden = false; }
    await googleRefresh();
  }
  $('hub-g-connect').addEventListener('click', (e) => googleAct('GOOGLE_CONNECT', e.currentTarget));
  $('hub-g-disconnect').addEventListener('click', (e) => {
    if (!confirm('Disconnect Google Calendar? PrivSight will revoke its access.')) return;
    googleAct('GOOGLE_DISCONNECT', e.currentTarget);
  });
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.privsightGoogle) googleRefresh(); });

  show(fromHash());
  googleRefresh();   // the sidebar shows a green dot when connected
})();
