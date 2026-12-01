/**
 * PrivSight — Floating island (content/island.js)
 *
 * The on-page UI. A dark "dynamic island" that floats over the website:
 *
 *   idle     a pill where the user types a task
 *   working  shrinks to the PrivSight robot, floating, its eyes looking around
 *   ask      grows into a card when the user's input is needed (login, OTP,
 *            autofill consent), with the same choices the side panel had
 *   done     grows into a card with the result and a box for the next task
 *
 * Drag it anywhere (the position is remembered across pages). The agent
 * itself runs in the background worker (background/agent-runner.js); this
 * script only renders the state it receives and sends button presses back.
 * Everything lives in a closed shadow root, and agent.js keeps the island out
 * of page captures, screenshots and the page lock.
 */
(() => {
  'use strict';

  // Re-injection safe: tear down a previous instance first
  if (typeof window.__PRIVSIGHT_ISLAND_CLEANUP__ === 'function') {
    try { window.__PRIVSIGHT_ISLAND_CLEANUP__(); } catch (_) {}
  }
  if (window.top !== window || !chrome.runtime?.id) return;

  const HOST_ID = 'privsight-island';
  const POS_KEY = 'privsightIslandPos';
  const FACE = chrome.runtime.getURL('icons/robot-face.png');
  const PILL_W = 440;
  const CARD_W = 400;
  const BUBBLE = 68;
  const MARGIN = 12;

  let state = { phase: 'idle', messages: [], ask: null, status: '' };
  let visible = false;
  let mode = null;                 // 'pill' | 'bubble' | 'card'
  let pos = { x: 0.5, y: 0.86 };   // island centre, as fractions of the viewport
  let drag = null;
  let draft = '';
  const cleanups = [];

  // ── DOM ─────────────────────────────────────────────────────
  const icon = (paths, size = 15) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICONS = {
    send: icon('<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>', 16),
    close: icon('<path d="M18 6L6 18"/><path d="M6 6l12 12"/>', 14),
    stop: icon('<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>', 12),
    plus: icon('<path d="M12 5v14"/><path d="M5 12h14"/>', 15),
    profile: icon('<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>', 14),
    dashboard: icon('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>', 14),
    shield: icon('<path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z"/>', 12),
  };
  const robot = (cls) =>
    `<span class="robot ${cls}"><img src="${FACE}" alt="" draggable="false"><span class="gaze"><i class="eye l"></i><i class="eye r"></i></span></span>`;

  const host = document.createElement('div');
  host.id = HOST_ID;
  const hs = host.style;
  [['position', 'fixed'], ['left', '0px'], ['top', '0px'], ['width', '0px'], ['height', '0px'],
    ['margin', '0px'], ['padding', '0px'], ['border', '0px'], ['z-index', '2147483647'], ['display', 'none'],
    ['visibility', 'visible'], ['opacity', '1'], ['transform', 'none'], ['overflow', 'visible'],
    ['transition', 'left .45s cubic-bezier(.3,1.25,.5,1), top .45s cubic-bezier(.3,1.25,.5,1)']]
    .forEach(([k, v]) => hs.setProperty(k, v, 'important'));

  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .island {
        --ink: #f4f5fb; --muted: #9ca3c4; --line: rgba(255,255,255,.09);
        --glass: rgba(12, 13, 22, .9); --accent: #a5b4fc; --accent-2: #8ef0d8;
        position: absolute; left: 0; top: 0; overflow: hidden;
        font: 400 13.5px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color: var(--ink); -webkit-font-smoothing: antialiased;
        background: var(--glass);
        -webkit-backdrop-filter: blur(20px) saturate(1.4); backdrop-filter: blur(20px) saturate(1.4);
        border: 1px solid var(--line);
        box-shadow: 0 18px 48px -12px rgba(4, 6, 20, .55), 0 2px 6px rgba(4, 6, 20, .25);
        transition:
          width .45s cubic-bezier(.3,1.25,.5,1), height .45s cubic-bezier(.3,1.25,.5,1),
          border-radius .45s cubic-bezier(.3,1.25,.5,1), background .3s ease, border-color .3s ease, box-shadow .3s ease;
        user-select: none; -webkit-user-select: none; touch-action: none;
      }
      .island.mode-pill { border-radius: 28px; cursor: grab; }
      .island.mode-card { border-radius: 24px; }
      .island.mode-bubble {
        border-radius: 50%; background: transparent; border-color: transparent; box-shadow: none;
        -webkit-backdrop-filter: none; backdrop-filter: none; overflow: visible; cursor: grab;
      }
      .island.dragging, .island.dragging * { cursor: grabbing !important; }
      .island.no-anim { transition: none !important; }

      /* Layers: one per mode, cross-faded while the island morphs */
      .layer { position: absolute; left: 0; top: 0; opacity: 0; visibility: hidden; pointer-events: none;
        transition: opacity .18s ease, visibility 0s linear .18s; }
      .mode-pill .pill, .mode-card .card, .mode-bubble .bubble {
        opacity: 1; visibility: visible; pointer-events: auto; transition: opacity .25s ease .14s, visibility 0s; }

      /* Robot: the PrivSight icon with live eyes */
      .robot { position: relative; display: block; flex: none; border-radius: 50%; overflow: hidden; }
      .robot img { width: 100%; height: 100%; display: block; pointer-events: none; }
      .gaze { position: absolute; inset: 0; }
      .eye { position: absolute; top: 40.5%; width: 6.2%; height: 11.7%; border-radius: 999px; background: #fff;
        box-shadow: 0 0 4px rgba(255,255,255,.85), 0 0 10px rgba(190,200,255,.5);
        transform-origin: 50% 50%; animation: blink 5.2s infinite; }
      .eye.l { left: 37.5%; }
      .eye.r { left: 56.3%; }
      @keyframes blink { 0%, 93%, 100% { transform: scaleY(1); } 95.5% { transform: scaleY(.12); } }
      @keyframes look {
        0%, 6%    { transform: translate(0, 0); }
        13%, 27%  { transform: translate(-11%, -2.5%); }
        34%, 46%  { transform: translate(11%, -4%); }
        53%, 64%  { transform: translate(9%, 4.5%); }
        71%, 82%  { transform: translate(-10%, 4%); }
        89%, 100% { transform: translate(0, 0); }
      }
      @keyframes bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-5px); } }
      @keyframes halo { 0%, 100% { opacity: .55; transform: scale(1); } 50% { opacity: .9; transform: scale(1.08); } }

      /* Working: the floating robot */
      .bubble { width: ${BUBBLE}px; height: ${BUBBLE}px; }
      .bubble .float { position: absolute; inset: 0; animation: bob 3.2s ease-in-out infinite; }
      .bubble .float::before { content: ""; position: absolute; inset: -9px; border-radius: 50%;
        background: radial-gradient(circle, rgba(165,180,252,.45) 0%, rgba(142,240,216,.18) 45%, transparent 70%);
        animation: halo 3.2s ease-in-out infinite; pointer-events: none; }
      .bubble .robot { position: absolute; inset: 0; width: 100%; height: 100%;
        box-shadow: 0 12px 30px -6px rgba(70, 80, 190, .55), 0 0 0 1px rgba(255,255,255,.35) inset; }
      .bubble .gaze { animation: look 7s ease-in-out infinite; }
      .stop { position: absolute; right: -4px; top: -4px; width: 24px; height: 24px; border-radius: 50%;
        display: grid; place-items: center; padding: 0; cursor: pointer; color: #fff;
        background: rgba(12,13,22,.92); border: 1px solid rgba(255,255,255,.18);
        box-shadow: 0 4px 12px rgba(0,0,0,.35); opacity: 0; transform: scale(.7);
        transition: opacity .18s ease, transform .18s ease; }
      .bubble:hover .stop, .stop:focus-visible { opacity: 1; transform: scale(1); }
      .stop:hover { background: #dc2626; border-color: #dc2626; }

      /* Pill: type a task */
      .pill { width: var(--pill-w, ${PILL_W}px); display: flex; align-items: flex-end; gap: 8px; padding: 9px 9px 9px 10px; }
      .pill .robot { width: 36px; height: 36px; margin-bottom: 1px; }
      .pill textarea { margin-bottom: 6px; }

      /* Card: result / ask */
      .card { width: var(--card-w, ${CARD_W}px); display: flex; flex-direction: column; }
      .head { display: flex; align-items: center; gap: 9px; padding: 12px 12px 10px 14px; cursor: grab; }
      .head .robot { width: 30px; height: 30px; }
      .title { font-weight: 650; font-size: 13.5px; letter-spacing: .01em; }
      .badge { display: inline-flex; align-items: center; gap: 4px; margin-left: 2px; padding: 2px 7px; border-radius: 999px;
        font-size: 10.5px; font-weight: 600; color: var(--accent-2); background: rgba(142,240,216,.1); }
      .spacer { flex: 1; }
      .ib { width: 28px; height: 28px; border-radius: 9px; border: 0; padding: 0; display: grid; place-items: center;
        background: transparent; color: var(--muted); cursor: pointer; transition: background .15s, color .15s; }
      .ib:hover { background: rgba(255,255,255,.08); color: var(--ink); }
      .ib:focus-visible, .btn:focus-visible, .send:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .body { padding: 2px 16px 12px; max-height: min(320px, 46vh); overflow-y: auto; user-select: text; -webkit-user-select: text;
        cursor: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.18) transparent; }
      .msg { margin: 0 0 10px; white-space: pre-wrap; word-wrap: break-word; }
      .msg:last-child { margin-bottom: 0; }
      .msg.user { margin-left: auto; width: fit-content; max-width: 88%; padding: 7px 11px; border-radius: 14px 14px 4px 14px;
        background: rgba(165,180,252,.14); color: #e4e7ff; font-size: 13px; }
      .msg.agent { color: var(--ink); }
      .msg.error { padding: 8px 11px; border-radius: 12px; background: rgba(248,113,113,.1); color: #fecaca; }
      .msg.stopped { color: var(--muted); font-style: italic; }
      .ask-title { font-weight: 650; font-size: 14px; margin: 0 0 6px; }
      .ask-text { margin: 0; color: #d6daee; white-space: pre-wrap; }
      .actions { display: flex; gap: 8px; padding: 0 14px 14px; }
      .actions:empty { display: none; }
      .btn { flex: 1; height: 36px; border-radius: 12px; font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
        cursor: pointer; border: 1px solid var(--line); background: rgba(255,255,255,.06); color: var(--ink);
        transition: background .15s, transform .1s; }
      .btn:hover { background: rgba(255,255,255,.12); }
      .btn:active { transform: scale(.98); }
      .btn.primary { border: 0; color: #0b0d1a; background: linear-gradient(135deg, #c7d2fe, #8ef0d8); }
      .btn.primary:hover { filter: brightness(1.06); }
      .btn:disabled { opacity: .55; cursor: default; filter: none; }
      .compose { display: flex; align-items: flex-end; gap: 8px; margin: 0 10px 10px; padding: 6px 6px 6px 12px;
        border-radius: 18px; background: rgba(255,255,255,.06); border: 1px solid var(--line); }
      .compose[hidden] { display: none; }

      textarea { flex: 1; min-width: 0; resize: none; border: 0; outline: 0; background: transparent; color: var(--ink);
        font: 400 14px/20px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; padding: 0; margin: 0;
        height: 20px; max-height: 120px; overflow-y: hidden; cursor: text; user-select: text; -webkit-user-select: text; }
      .compose textarea { margin-bottom: 7px; }
      textarea::placeholder { color: #7c829f; }
      .send { flex: none; width: 34px; height: 34px; border-radius: 50%; border: 0; padding: 0; display: grid; place-items: center;
        cursor: pointer; color: #0b0d1a; background: linear-gradient(135deg, #c7d2fe, #8ef0d8); transition: transform .12s, opacity .15s; }
      .send:hover { transform: scale(1.06); }
      .send:disabled { opacity: .35; cursor: default; transform: none; }
      .pill .tools { display: flex; align-items: center; gap: 1px; margin-bottom: 3px; }
      .hint { padding: 0 16px 10px; font-size: 11px; color: #7c829f; display: flex; align-items: center; gap: 5px; }

      @media (prefers-reduced-motion: reduce) {
        .bubble .gaze, .bubble .float, .bubble .float::before, .eye { animation: none !important; }
        .island, .layer { transition-duration: .01s !important; }
      }
    </style>

    <div class="island mode-pill" role="region" aria-label="PrivSight">
      <div class="layer bubble" role="status">
        <div class="float">${robot('lg')}</div>
        <button class="stop" type="button" title="Stop task" aria-label="Stop task">${ICONS.stop}</button>
      </div>

      <div class="layer pill">
        ${robot('sm')}
        <textarea rows="1" placeholder="Ask PrivSight to do something on this page…" aria-label="Ask PrivSight"></textarea>
        <div class="tools">
          <button class="ib profile" type="button" title="Autofill profile" aria-label="Autofill profile">${ICONS.profile}</button>
          <button class="ib dashboard" type="button" title="Privacy dashboard" aria-label="Privacy dashboard">${ICONS.dashboard}</button>
          <button class="ib close" type="button" title="Hide PrivSight" aria-label="Hide PrivSight">${ICONS.close}</button>
        </div>
        <button class="send" type="button" title="Send" aria-label="Send" disabled>${ICONS.send}</button>
      </div>

      <div class="layer card" role="dialog" aria-label="PrivSight">
        <div class="head">
          ${robot('sm')}
          <span class="title">PrivSight</span>
          <span class="badge">${ICONS.shield}Private</span>
          <span class="spacer"></span>
          <button class="ib new" type="button" title="New task" aria-label="New task">${ICONS.plus}</button>
          <button class="ib profile" type="button" title="Autofill profile" aria-label="Autofill profile">${ICONS.profile}</button>
          <button class="ib dashboard" type="button" title="Privacy dashboard" aria-label="Privacy dashboard">${ICONS.dashboard}</button>
          <button class="ib close" type="button" title="Hide PrivSight" aria-label="Hide PrivSight">${ICONS.close}</button>
        </div>
        <div class="body" aria-live="polite"></div>
        <div class="actions"></div>
        <div class="compose">
          <textarea rows="1" placeholder="Ask a follow-up…" aria-label="Ask PrivSight"></textarea>
          <button class="send" type="button" title="Send" aria-label="Send" disabled>${ICONS.send}</button>
        </div>
        <div class="hint">${ICONS.shield}Personal data is masked on this device before anything reaches the AI.</div>
      </div>
    </div>`;

  const $ = (sel) => shadow.querySelector(sel);
  const island = $('.island');
  const layers = { pill: $('.pill'), card: $('.card'), bubble: $('.bubble') };
  const ui = {
    pillInput: $('.pill textarea'),
    pillSend: $('.pill .send'),
    cardInput: $('.card textarea'),
    cardSend: $('.card .send'),
    compose: $('.compose'),
    body: $('.body'),
    actions: $('.actions'),
    hint: $('.hint'),
    newBtn: $('.card .new'),
    cardClose: $('.card .close'),
    stop: $('.stop'),
  };

  // ── Messaging with the background runner ────────────────────
  function send(message) {
    try {
      chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
    } catch (_) { /* extension reloaded: this page needs a refresh */ }
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('ISLAND_')) return false;
    if (message.type === 'ISLAND_PING') {
      sendResponse({ ok: true });
    } else if (message.type === 'ISLAND_STATE') {
      visible = Boolean(message.visible);
      if (message.state) state = message.state;
      render();
      sendResponse({ ok: true });
    } else if (message.type === 'ISLAND_FOCUS') {
      focusInput();
      sendResponse({ ok: true });
    }
    return false;
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  cleanups.push(() => chrome.runtime.onMessage.removeListener(onRuntimeMessage));

  // ── Rendering ───────────────────────────────────────────────
  function modeFor(s) {
    if (s.phase === 'working') return 'bubble';
    if (s.phase === 'ask' || (s.phase === 'done' && s.messages.length)) return 'card';
    return 'pill';
  }

  function render() {
    if (!visible) {
      hs.setProperty('display', 'none', 'important');
      mode = null;
      return;
    }
    hs.setProperty('display', 'block', 'important');

    const next = modeFor(state);
    const appearing = mode === null;
    const changed = next !== mode;
    mode = next;
    // Appearing: place it without the morph / slide animation
    island.className = `island mode-${mode}${appearing ? ' no-anim' : ''}`;
    if (appearing) requestAnimationFrame(() => requestAnimationFrame(() => island.classList.remove('no-anim')));

    if (mode === 'bubble') {
      layers.bubble.setAttribute('aria-label', `PrivSight is working${state.status ? `: ${state.status}` : ''}`);
      layers.bubble.title = state.status || 'PrivSight is working';
    } else if (mode === 'card') {
      renderCard();
    }
    syncDraft();
    layout(!appearing);
    if (changed && mode !== 'bubble') setTimeout(focusInput, 260);
  }

  function renderCard() {
    const asking = state.phase === 'ask' && state.ask;
    ui.body.replaceChildren();
    ui.actions.replaceChildren();
    ui.compose.hidden = Boolean(asking);
    ui.newBtn.hidden = Boolean(asking);
    ui.cardClose.hidden = Boolean(asking);
    ui.hint.hidden = Boolean(asking);

    if (asking) {
      const ask = state.ask;
      const title = document.createElement('p');
      title.className = 'ask-title';
      title.textContent = ask.title || 'Your input is needed';
      const text = document.createElement('p');
      text.className = 'ask-text';
      text.textContent = ask.text || '';
      ui.body.append(title, text);

      const buttons = ask.mode === 'autofill'
        ? [['yes', 'Yes, autofill', true], ['no', "No, I'll type it", false]]
        : [['ok', ask.waiting ? 'Waiting for page submission…' : ask.retry ? 'Try again' : 'OK', true], ['stop', 'Stop', false]];
      for (const [answer, label, primary] of buttons) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn${primary ? ' primary' : ''}`;
        btn.textContent = label;
        btn.disabled = answer === 'ok' && Boolean(ask.waiting);
        btn.addEventListener('click', () => send({ type: 'ISLAND_ASK', answer }));
        ui.actions.append(btn);
      }
      return;
    }

    for (const m of state.messages) {
      const p = document.createElement('p');
      p.className = `msg ${m.role}${m.kind ? ` ${m.kind}` : ''}`;
      p.textContent = m.text;
      ui.body.append(p);
    }
    requestAnimationFrame(() => { ui.body.scrollTop = ui.body.scrollHeight; });
  }

  /** Sizes the island to the active layer and places it around the saved centre. */
  function layout(animate = true) {
    if (!visible || !mode) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    island.style.setProperty('--pill-w', `${Math.min(PILL_W, vw - 2 * MARGIN)}px`);
    island.style.setProperty('--card-w', `${Math.min(CARD_W, vw - 2 * MARGIN)}px`);
    const layer = layers[mode];
    const w = layer.offsetWidth;
    const h = layer.offsetHeight;
    island.style.width = `${w}px`;
    island.style.height = `${h}px`;

    const left = clamp(pos.x * vw - w / 2, MARGIN, vw - w - MARGIN);
    const top = clamp(pos.y * vh - h / 2, MARGIN, vh - h - MARGIN);
    hs.setProperty('transition', animate && !drag
      ? 'left .45s cubic-bezier(.3,1.25,.5,1), top .45s cubic-bezier(.3,1.25,.5,1)'
      : 'none', 'important');
    hs.setProperty('left', `${Math.round(left)}px`, 'important');
    hs.setProperty('top', `${Math.round(top)}px`, 'important');
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.max(lo, v)));

  // ── Typing & sending ────────────────────────────────────────
  function activeInput() {
    return mode === 'pill' ? ui.pillInput : mode === 'card' && !ui.compose.hidden ? ui.cardInput : null;
  }

  function syncDraft() {
    for (const [input, button] of [[ui.pillInput, ui.pillSend], [ui.cardInput, ui.cardSend]]) {
      if (input.value !== draft) input.value = draft;
      button.disabled = !draft.trim();
      autosize(input);
    }
  }

  function autosize(input) {
    input.style.height = 'auto';
    const h = Math.min(input.scrollHeight || 20, 120);
    input.style.height = `${Math.max(20, h)}px`;
    input.style.overflowY = input.scrollHeight > 120 ? 'auto' : 'hidden';
  }

  function focusInput() {
    const input = activeInput();
    if (input && visible) input.focus({ preventScroll: true });
  }

  function submit() {
    const prompt = draft.trim();
    if (!prompt || state.phase === 'working' || state.phase === 'ask') return;
    draft = '';
    // Shrink straight away; the runner's state update follows
    state = { ...state, phase: 'working', messages: [...state.messages, { role: 'user', text: prompt }] };
    render();
    send({ type: 'ISLAND_SUBMIT', prompt });
  }

  for (const [input, button] of [[ui.pillInput, ui.pillSend], [ui.cardInput, ui.cardSend]]) {
    input.addEventListener('input', () => {
      draft = input.value;
      button.disabled = !draft.trim();
      autosize(input);
      layout(false);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    button.addEventListener('click', submit);
  }

  shadow.querySelectorAll('.profile').forEach((b) => b.addEventListener('click', () => send({ type: 'ISLAND_OPEN', target: 'profile' })));
  shadow.querySelectorAll('.dashboard').forEach((b) => b.addEventListener('click', () => send({ type: 'ISLAND_OPEN', target: 'dashboard' })));
  shadow.querySelectorAll('.close').forEach((b) => b.addEventListener('click', () => send({ type: 'ISLAND_CLOSE' })));
  ui.newBtn.addEventListener('click', () => {
    state = { ...state, phase: 'idle', messages: [], ask: null };
    render();
    send({ type: 'ISLAND_NEW' });
  });
  ui.stop.addEventListener('click', () => send({ type: 'ISLAND_STOP' }));

  // Keys typed in the island must not reach the page's own shortcuts
  // (they would see a keystroke on a plain <div> and act on it).
  ['keydown', 'keyup', 'keypress', 'input', 'beforeinput', 'paste', 'copy', 'cut',
    'compositionstart', 'compositionupdate', 'compositionend', 'wheel']
    .forEach((type) => island.addEventListener(type, (e) => e.stopPropagation()));

  // ── Dragging ────────────────────────────────────────────────
  const NO_DRAG = 'textarea, button, .body, a, input';

  island.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest(NO_DRAG)) return;
    const rect = island.getBoundingClientRect();
    drag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      moved: false,
    };
    island.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  island.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    island.classList.add('dragging');
    pos = { x: (drag.cx + dx) / window.innerWidth, y: (drag.cy + dy) / window.innerHeight };
    layout(false);
  });

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    island.classList.remove('dragging');
    try { island.releasePointerCapture(e.pointerId); } catch (_) {}
    if (!moved) {
      if (mode === 'pill') focusInput();
      return;
    }
    // Keep the saved centre inside the viewport
    const rect = island.getBoundingClientRect();
    pos = {
      x: (rect.left + rect.width / 2) / window.innerWidth,
      y: (rect.top + rect.height / 2) / window.innerHeight,
    };
    try { chrome.storage.local.set({ [POS_KEY]: pos }); } catch (_) {}
  }
  island.addEventListener('pointerup', endDrag);
  island.addEventListener('pointercancel', endDrag);

  const onResize = () => layout(false);
  window.addEventListener('resize', onResize);
  cleanups.push(() => window.removeEventListener('resize', onResize));

  // Position dragged on another page / tab
  const onStorage = (changes, area) => {
    if (area !== 'local' || !changes[POS_KEY] || drag) return;
    const next = changes[POS_KEY].newValue;
    if (next && Number.isFinite(next.x) && Number.isFinite(next.y)) {
      pos = next;
      layout();
    }
  };
  chrome.storage.onChanged.addListener(onStorage);
  cleanups.push(() => chrome.storage.onChanged.removeListener(onStorage));

  // ── Start ───────────────────────────────────────────────────
  (document.documentElement || document.body).appendChild(host);

  chrome.storage.local.get(POS_KEY, (items) => {
    const saved = !chrome.runtime.lastError && items?.[POS_KEY];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) pos = saved;
    try {
      chrome.runtime.sendMessage({ type: 'ISLAND_HELLO' }, (resp) => {
        if (chrome.runtime.lastError || !resp?.ok) return;
        visible = Boolean(resp.visible);
        if (resp.state) state = resp.state;
        render();
      });
    } catch (_) { /* extension context gone */ }
  });

  window.__PRIVSIGHT_ISLAND_CLEANUP__ = () => {
    cleanups.forEach((fn) => { try { fn(); } catch (_) {} });
    host.remove();
    window.__PRIVSIGHT_ISLAND_CLEANUP__ = null;
  };
})();
