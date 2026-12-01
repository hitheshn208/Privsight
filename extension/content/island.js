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
  const DOCK_KEY = 'privsightIslandDocked';
  const DRAFT_KEY = 'privsightIslandDraft';   // half-typed message, shared by every tab
  const DOCK_W = 400;
  const DOCK_GAP = 10;

  let state = {
    phase: 'idle', messages: [], ask: null, status: '', stats: null, plan: null, pendingUpdate: false, memory: null,
    review: null, reviewArmed: false, reviewSites: [],
  };
  const SITE_HOST = location.hostname.replace(/^www\./, '').toLowerCase();
  let visible = false;
  let docked = false;              // shown as a full-height side panel
  let mode = null;                 // 'bubble' (working robot) | 'dock' (side panel)
  let lastPhase = null;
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
    profile: icon('<circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3"/><path d="M16 7l3 3"/><path d="M14 9l2 2"/>', 14),
    dashboard: icon('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>', 14),
    shield: icon('<path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z"/>', 12),
    dock: icon('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M14 4v16"/>', 15),
    eye: icon('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', 15),
    edit: icon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>', 12),
    float: icon('<rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="11" y="11" width="7" height="6" rx="1.2" fill="currentColor" stroke="none"/>', 15),
  };
  const robot = (cls = '') =>
    `<span class="robot ${cls}"><img src="${FACE}" alt="" draggable="false"><span class="gaze"><i class="eye l"></i><i class="eye r"></i></span>` +
    '<span class="redact" aria-hidden="true"><svg viewBox="0 0 120 30"><text x="60" y="23" text-anchor="middle" textLength="114" lengthAdjust="spacingAndGlyphs">[REDACTED]</text></svg></span></span>';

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
        --ink: #ffffff; --soft: #e2e6ff; --muted: #a3a9c9; --line: rgba(255,255,255,.1);
        --glass: rgba(7, 8, 15, .95);
        --accent: #818cf8; --violet: #a78bfa; --teal: #2dd4bf;
        --grad: linear-gradient(135deg, #818cf8 0%, #a78bfa 48%, #2dd4bf 100%);
        position: absolute; left: 0; top: 0; overflow: hidden;
        font: 400 13.5px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color: var(--ink); -webkit-font-smoothing: antialiased;
        /* glass fill + a thin gradient rim */
        background:
          linear-gradient(var(--glass), var(--glass)) padding-box,
          linear-gradient(135deg, rgba(129,140,248,.7), rgba(167,139,250,.35) 45%, rgba(45,212,191,.6)) border-box;
        -webkit-backdrop-filter: blur(22px) saturate(1.6); backdrop-filter: blur(22px) saturate(1.6);
        border: 1px solid transparent;
        /* a real drop shadow on the page: tight contact shadow + soft lifted one */
        box-shadow: 0 1px 2px rgba(15, 18, 30, .22), 0 6px 12px -4px rgba(15, 18, 30, .22),
          0 24px 40px -14px rgba(15, 18, 30, .42), 0 44px 70px -30px rgba(15, 18, 30, .35);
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
      .mode-pill .pill, .mode-card .card, .mode-bubble .bubble, .mode-dock .dock {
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
      .eye { transition: opacity .18s ease; }
      /* Now and then while working the eyes turn into a glowing [REDACTED]: the agent can't see your data */
      .redact { position: absolute; left: 25%; width: 50%; top: 36.5%; height: 16%; opacity: 0; pointer-events: none; }
      .redact svg { width: 100%; height: 100%; display: block; overflow: visible;
        filter: drop-shadow(0 0 1px rgba(255,255,255,.95)) drop-shadow(0 0 3px rgba(147,197,253,.85)); }
      .redact text { fill: #fff; font: 600 27px/1 Bahnschrift, "Arial Narrow", "Segoe UI", system-ui, sans-serif; }
      .island.redacting :is(.bubble, .look) .eye { opacity: 0; }
      .island.redacting :is(.bubble, .look) .redact { animation: redactIn 1.8s ease both; }
      @keyframes redactIn {
        0% { opacity: 0; transform: scale(.92); }
        9% { opacity: 1; transform: scale(1); }
        13% { opacity: .35; }
        17%, 84% { opacity: 1; transform: scale(1); }
        100% { opacity: 0; transform: scale(.97); }
      }
      @keyframes blink { 0%, 93%, 100% { transform: scaleY(1); } 95.5% { transform: scaleY(.12); } }
      @keyframes look {
        0%, 6%    { transform: translate(0, 0); }
        13%, 27%  { transform: translate(-11%, -2.5%); }
        34%, 46%  { transform: translate(11%, -4%); }
        53%, 64%  { transform: translate(9%, 4.5%); }
        71%, 82%  { transform: translate(-10%, 4%); }
        89%, 100% { transform: translate(0, 0); }
      }
      @keyframes bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-7px); } }
      /* the shadow on the page shrinks and fades as the robot rises */
      @keyframes ground { 0%, 100% { transform: scale(1); opacity: .55; } 50% { transform: scale(.72); opacity: .28; } }

      /* Working: the floating robot */
      .bubble { width: ${BUBBLE}px; height: ${BUBBLE}px; }
      .bubble .ground { position: absolute; left: 14%; right: 14%; bottom: -13px; height: 10px; border-radius: 50%;
        background: radial-gradient(ellipse at center, rgba(10,12,24,.85) 0%, rgba(10,12,24,.35) 50%, transparent 72%);
        filter: blur(2px); animation: ground 3.2s ease-in-out infinite; pointer-events: none; }
      .bubble .float { position: absolute; inset: 0; animation: bob 3.2s ease-in-out infinite; }
      .bubble .robot { position: absolute; inset: 0; width: 100%; height: 100%;
        box-shadow: 0 6px 12px -6px rgba(10,12,24,.45), 0 0 0 1px rgba(255,255,255,.45) inset; }
      .bubble .gaze, .island.is-working .look .gaze { animation: look 7s ease-in-out infinite; }
      .stop { position: absolute; right: -4px; top: -4px; width: 24px; height: 24px; border-radius: 50%;
        display: grid; place-items: center; padding: 0; cursor: pointer; color: #fff;
        background: rgba(12,13,22,.92); border: 1px solid rgba(255,255,255,.18);
        box-shadow: 0 4px 12px rgba(0,0,0,.35); opacity: 0; transform: scale(.7);
        transition: opacity .18s ease, transform .18s ease; }
      .bubble:hover .stop, .stop:focus-visible { opacity: 1; transform: scale(1); }
      .stop:hover { background: #f43f5e; border-color: #f43f5e; }
      .goal-btn { position: absolute; left: -4px; top: -4px; width: 24px; height: 24px; border-radius: 50%;
        display: grid; place-items: center; padding: 0; cursor: pointer; color: #fff;
        background: rgba(12,13,22,.92); border: 1px solid rgba(255,255,255,.18);
        box-shadow: 0 4px 12px rgba(0,0,0,.35); opacity: 0; transform: scale(.7);
        transition: opacity .18s ease, transform .18s ease; }
      .bubble:hover .goal-btn, .goal-btn:focus-visible { opacity: 1; transform: scale(1); }
      .goal-btn:hover { background: #6366f1; border-color: #6366f1; }
      .b-prog { position: absolute; left: 50%; bottom: -24px; transform: translateX(-50%); padding: 2px 8px; border-radius: 999px;
        font: 700 11px/16px system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; white-space: nowrap;
        background: rgba(12,13,22,.92); border: 1px solid rgba(255,255,255,.18); pointer-events: none; }
      .b-prog:empty { display: none; }

      /* Pill: type a task */
      .pill { width: var(--pill-w, ${PILL_W}px); display: flex; align-items: center; gap: 8px; padding: 9px 9px 9px 10px; }
      .pill .robot { width: 36px; height: 36px; }
      .pill textarea { margin: 0; align-self: center; }

      /* Card: result / ask */
      .card { width: var(--card-w, ${CARD_W}px); display: flex; flex-direction: column; }
      .head { display: flex; align-items: center; gap: 9px; padding: 12px 12px 10px 14px; cursor: grab; }
      .head .robot { width: 30px; height: 30px; }
      .title { font-weight: 700; font-size: 14px; letter-spacing: .01em;
        background: linear-gradient(90deg, #ffffff 30%, #c7d2fe); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .spacer { flex: 1; }
      .ib { width: 28px; height: 28px; border-radius: 9px; border: 0; padding: 0; display: grid; place-items: center;
        background: transparent; color: var(--muted); cursor: pointer; transition: background .15s, color .15s; }
      .ib:hover { background: rgba(129,140,248,.18); color: var(--ink); }
      .ib:focus-visible, .btn:focus-visible, .send:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      .body { padding: 2px 16px 12px; max-height: min(320px, 46vh); overflow-y: auto; user-select: text; -webkit-user-select: text;
        cursor: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.18) transparent; }
      .msg { margin: 0 0 10px; white-space: pre-wrap; word-wrap: break-word; }
      .msg:last-child { margin-bottom: 0; }
      .msg.user { margin-left: auto; width: fit-content; max-width: 88%; padding: 7px 12px; border-radius: 16px 16px 4px 16px;
        background: linear-gradient(135deg, rgba(129,140,248,.62), rgba(167,139,250,.45) 55%, rgba(45,212,191,.4));
        border: 1px solid rgba(255,255,255,.1); color: #fff; font-size: 13px; }
      .msg.agent { color: var(--soft); }
      .msg.error { padding: 8px 12px; border-radius: 12px; background: rgba(244,63,94,.14);
        border: 1px solid rgba(244,63,94,.35); color: #fecdd3; }
      .msg.stopped { color: var(--muted); font-style: italic; }
      .msg.md { white-space: normal; line-height: 1.5; }
      .md > :first-child { margin-top: 0; }
      .md > :last-child { margin-bottom: 0; }
      .md p { margin: 0 0 8px; }
      .md h3, .md h4, .md h5, .md h6 { margin: 12px 0 6px; color: var(--ink); font-weight: 700; line-height: 1.3; }
      .md h3 { font-size: 15px; } .md h4 { font-size: 14px; } .md h5, .md h6 { font-size: 13px; }
      .md strong { color: var(--ink); font-weight: 700; }
      .md em { font-style: italic; }
      .md del { opacity: .7; }
      .md a { color: #a5b4fc; text-decoration: underline; text-underline-offset: 2px; word-break: break-word; }
      .md a:hover { color: #c7d2fe; }
      .md ul, .md ol { margin: 0 0 8px; padding-left: 20px; }
      .md li { margin: 2px 0; }
      .md li > ul, .md li > ol { margin: 2px 0 0; }
      .md li::marker { color: var(--accent); }
      .md code { font: 12px/1.4 ui-monospace, SFMono-Regular, Consolas, monospace; padding: 1px 5px; border-radius: 5px;
        background: rgba(255,255,255,.08); color: #e0e7ff; }
      .md pre { margin: 0 0 8px; padding: 8px 10px; border-radius: 8px; background: rgba(0,0,0,.3); overflow-x: auto; }
      .md pre code { padding: 0; background: none; white-space: pre; }
      .md blockquote { margin: 0 0 8px; padding: 2px 0 2px 10px; border-left: 3px solid rgba(129,140,248,.6); color: var(--muted); }
      .md hr { border: 0; border-top: 1px solid rgba(255,255,255,.12); margin: 10px 0; }
      .md .md-table { margin: 0 0 8px; overflow-x: auto; border-radius: 8px; border: 1px solid rgba(255,255,255,.1); }
      .md table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
      .md th, .md td { padding: 6px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid rgba(255,255,255,.08); }
      .md th { background: rgba(129,140,248,.16); color: var(--ink); font-weight: 600; white-space: nowrap; }
      .md tbody tr:last-child td { border-bottom: 0; }
      .md tbody tr:nth-child(even) td { background: rgba(255,255,255,.03); }
      .md .md-token { display: inline-block; padding: 0 6px; border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 17px;
        background: rgba(45,212,191,.16); border: 1px solid rgba(45,212,191,.4); color: #99f6e4; vertical-align: 1px; }
      .ask-title { font-weight: 700; font-size: 14.5px; margin: 0 0 6px; color: #fff; }
      .ask-text { margin: 0; color: var(--soft); white-space: pre-wrap; }
      .ask-hint { margin: 8px 0 0; font-size: 12px; color: var(--muted); }
      .actions { display: flex; gap: 8px; padding: 0 14px 14px; }
      .actions:empty { display: none; }
      .btn { flex: 1; height: 36px; border-radius: 12px; font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
        cursor: pointer; border: 1px solid var(--line); background: rgba(255,255,255,.06); color: var(--ink);
        transition: background .15s, transform .1s; }
      .btn:hover { background: rgba(255,255,255,.12); }
      .btn:active { transform: scale(.98); }
      .btn.primary { border: 0; color: #fff; background: var(--grad); text-shadow: 0 1px 2px rgba(30,27,75,.35);
        box-shadow: 0 2px 6px -2px rgba(0,0,0,.5); }
      .btn.primary:hover { filter: brightness(1.08) saturate(1.1); }
      .btn:disabled { opacity: .55; cursor: default; filter: none; }
      .btn.fill { width: 100%; margin-top: 12px; display: flex; align-items: center; justify-content: center; gap: 8px;
        background: rgba(96,165,250,.1); border-color: rgba(147,197,253,.3); color: #dbeafe; }
      .btn.fill:hover { background: rgba(96,165,250,.18); }
      .btn.fill[hidden] { display: none; }
      .compose { display: flex; align-items: flex-end; gap: 8px; margin: 0 10px 10px; padding: 6px 6px 6px 12px;
        border-radius: 18px; background: rgba(255,255,255,.07); border: 1px solid var(--line);
        transition: border-color .2s, box-shadow .2s; }
      .compose:focus-within { border-color: rgba(129,140,248,.7); box-shadow: 0 0 0 3px rgba(129,140,248,.18); }
      .compose[hidden] { display: none; }

      textarea { flex: 1; min-width: 0; resize: none; border: 0; outline: 0; background: transparent; color: var(--ink);
        font: 400 14px/20px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; padding: 0; margin: 0;
        height: 20px; max-height: 120px; overflow-y: hidden; cursor: text; user-select: text; -webkit-user-select: text; }
      .compose textarea { margin-bottom: 7px; }
      textarea::placeholder { color: #8a90b0; }
      .send { flex: none; width: 34px; height: 34px; border-radius: 50%; border: 0; padding: 0; display: grid; place-items: center;
        cursor: pointer; color: #fff; background: var(--grad); box-shadow: 0 2px 6px -2px rgba(0,0,0,.55);
        transition: transform .12s, opacity .15s; }
      .send:hover { transform: scale(1.07); }
      .send:disabled { opacity: .3; cursor: default; transform: none; box-shadow: none; filter: grayscale(.4); }
      .pill .tools { display: flex; align-items: center; gap: 1px; }
      .hint { padding: 0 16px 11px; font-size: 11px; color: #8a90b0; display: flex; align-items: center; gap: 5px; }
      .hint svg { color: var(--teal); }

      /* Docked: full-height side panel (like the old side panel) */
      .island.mode-dock { border-radius: 22px; }
      .dock { width: var(--dock-w, 400px); height: var(--dock-h, 600px); display: flex; flex-direction: column; }
      .d-head { display: flex; align-items: center; gap: 10px; padding: 14px 12px 12px 16px; border-bottom: 1px solid var(--line); }
      .d-head .robot { width: 36px; height: 36px; }
      .d-title { display: flex; flex-direction: column; gap: 1px; }
      .d-status { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 600; color: var(--muted); }
      .d-status i { width: 7px; height: 7px; border-radius: 50%; background: #34d399; }
      .d-status.working i { background: var(--accent); animation: pulse 1.2s ease-in-out infinite; }
      .d-status.ask i { background: #fbbf24; }
      .d-status.error i { background: #fb7185; }
      @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .35; transform: scale(.75); } }
      .d-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
      .d-stats div { padding: 9px 10px; border-radius: 12px; background: rgba(255,255,255,.05); border: 1px solid var(--line); }
      .d-stats b { display: block; font-size: 18px; font-weight: 700; color: #fff; font-variant-numeric: tabular-nums; }
      .d-stats span { display: block; font-size: 10.5px; color: var(--muted); line-height: 1.3; }
      .d-stats .masked b { background: var(--grad); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .d-body { flex: 1; min-height: 0; overflow-y: auto; padding: 16px; user-select: text; -webkit-user-select: text;
        overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.18) transparent; }
      .d-empty { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 6px; padding: 10px; }
      .d-empty .robot { width: 92px; height: 92px; margin-bottom: 10px; box-shadow: 0 14px 22px -12px rgba(0,0,0,.7); }
      .d-empty h3 { margin: 0; font-size: 16px; font-weight: 700; color: #fff; }
      .d-empty p { margin: 0 0 12px; color: var(--muted); font-size: 12.5px; max-width: 280px; }
      .chips { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
      .chip { height: 30px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--line); background: rgba(255,255,255,.05);
        color: var(--soft); font: 500 12.5px/1 system-ui, -apple-system, "Segoe UI", sans-serif; cursor: pointer; transition: background .15s, border-color .15s; }
      .chip:hover { background: rgba(129,140,248,.18); border-color: rgba(129,140,248,.5); }
      .d-ask { margin: 0 12px 10px; padding: 14px; border-radius: 16px; background: rgba(255,255,255,.05); border: 1px solid var(--line); }
      .d-ask .actions { padding: 12px 0 0; }
      .d-working { display: flex; align-items: center; gap: 10px; margin: 0 12px 10px; padding: 10px 10px 10px 12px;
        border-radius: 16px; background: rgba(129,140,248,.1); border: 1px solid rgba(129,140,248,.28); }
      .d-working .robot { width: 30px; height: 30px; }
      .d-working span { flex: 1; min-width: 0; font-size: 12.5px; color: var(--soft); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .d-working .btn { flex: none; height: 30px; padding: 0 14px; border-radius: 10px; }
      .d-working .btn:hover { background: #f43f5e; border-color: #f43f5e; }
      .dock .compose { margin: 0 12px 10px; }

      /* Side panel look: black, a slow blue glow rising from the bottom, deep shadows */
      .island.mode-dock {
        background:
          linear-gradient(#030408, #030408) padding-box,
          linear-gradient(180deg, rgba(255,255,255,.16), rgba(255,255,255,.05) 40%, rgba(96,165,250,.45)) border-box;
        box-shadow: 0 0 0 1px rgba(0,0,0,.6), 0 2px 4px rgba(0,0,0,.35), 0 18px 36px -10px rgba(0,0,0,.6),
          -28px 0 60px -12px rgba(0,0,0,.55), 0 50px 100px -20px rgba(0,0,0,.7), 0 30px 70px -30px rgba(37,99,235,.55);
      }
      .dock > *:not(.d-glow) { position: relative; z-index: 1; }
      .d-glow { position: absolute; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; border-radius: inherit; opacity: .86;
        transition: opacity .7s ease; }
      /* Glow is only the welcome screen; once a chat exists the panel is plain black */
      .dock.has-chat .d-glow { opacity: 0; }
      .dock.has-chat .d-glow::before, .dock.has-chat .d-glow::after { animation-play-state: paused; }
      .d-glow::before, .d-glow::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; will-change: transform, opacity; }
      /* Black fading through navy into blue, pale blue at the very bottom (as in the reference) */
      .d-glow::before { height: 44%; transform-origin: 50% 100%;
        background: linear-gradient(180deg, rgba(1,4,11,0) 0%, rgb(3,21,43) 24%, rgb(5,38,79) 46%, rgb(8,64,125) 64%,
          rgb(19,93,178) 80%, rgb(50,116,190) 88%, rgb(72,132,206) 95%, rgb(108,160,222) 100%);
        animation: glowBreathe 9s ease-in-out infinite alternate; }
      /* Soft light rising from the bottom centre */
      .d-glow::after { height: 13%; left: -20%; right: -20%;
        background: radial-gradient(60% 100% at 50% 100%, rgba(170,205,245,.28) 0%, rgba(120,170,235,.12) 50%, transparent 80%);
        filter: blur(6px); animation: glowDrift 7s ease-in-out infinite alternate; }
      @keyframes glowBreathe { from { transform: scaleY(1); opacity: .93; } to { transform: scaleY(1.05); opacity: 1; } }
      @keyframes glowDrift { from { transform: translate3d(-5%, 3%, 0); opacity: .75; } to { transform: translate3d(5%, 0, 0); opacity: 1; } }
      /* Blue only inside the panel (accents, user messages) */
      .dock { --accent: #60a5fa; --grad: linear-gradient(135deg, #93c5fd 0%, #3b82f6 50%, #38bdf8 100%); }
      .dock .msg.user { border-color: rgba(191,219,254,.22);
        background: linear-gradient(120deg, #1d4ed8, #2563eb 35%, #3b82f6 65%, #0ea5e9) 0 0 / 220% 100%;
        box-shadow: 0 6px 16px -8px rgba(37,99,235,.7), inset 0 1px 0 rgba(255,255,255,.18);
        filter: brightness(.9) saturate(.92); animation: msgShift 7s ease-in-out infinite alternate; }
      @keyframes msgShift { to { background-position: 100% 0; } }
      .dock .ib:hover { background: rgba(96,165,250,.18); }
      .dock .d-working { border-color: rgba(147,197,253,.28); }
      .dock .d-head, .dock .d-stats { border-bottom-color: rgba(255,255,255,.07); }
      /* Top cards: dark glass with a faint blue tint and a lit top edge, to match the glow below */
      .dock .d-stats div, .dock .d-site, .dock .d-mem, .dock .d-plan {
        background: linear-gradient(180deg, rgba(96,165,250,.09), rgba(37,99,235,.03) 60%, rgba(255,255,255,.015));
        border-color: rgba(147,197,253,.13);
        box-shadow: inset 0 1px 0 rgba(191,219,254,.1), 0 6px 16px -10px rgba(0,0,0,.8); }
      .dock .d-stats div { position: relative; overflow: hidden; transition: border-color .25s, transform .25s; }
      .dock .d-stats div::after { content: ""; position: absolute; left: 14%; right: 14%; top: 0; height: 1px;
        background: linear-gradient(90deg, transparent, rgba(147,197,253,.55), transparent); }
      .dock .d-stats div:hover { border-color: rgba(147,197,253,.28); transform: translateY(-1px); }
      .dock .d-stats b { color: #f1f6ff; text-shadow: 0 0 14px rgba(96,165,250,.25); }
      .dock .d-stats span { color: rgba(191,219,254,.62); }
      .dock .d-stats .masked b { background: linear-gradient(180deg, #bfdbfe, #60a5fa); -webkit-background-clip: text; background-clip: text; color: transparent; text-shadow: none; }
      .dock .d-site { transition: border-color .2s, background .2s; }
      .dock .d-site:hover { border-color: rgba(147,197,253,.32); background: linear-gradient(180deg, rgba(96,165,250,.13), rgba(37,99,235,.04)); }
      .dock .d-site input, .dock .d-mem .m-on { -webkit-appearance: none; appearance: none; flex: none; width: 17px; height: 17px; margin: 0;
        border-radius: 5px; cursor: pointer; border: 1px solid rgba(147,197,253,.45); background: rgba(96,165,250,.08) center / 11px no-repeat;
        transition: background-color .15s, border-color .15s, box-shadow .15s; }
      .dock .d-mem .m-on { width: 14px; height: 14px; border-radius: 4px; background-size: 9px; }
      .dock .d-site input:hover, .dock .d-mem .m-on:hover { border-color: rgba(191,219,254,.7); }
      .dock .d-site input:checked, .dock .d-mem .m-on:checked { border-color: #60a5fa; background-color: #3b82f6;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 6.2l2.3 2.3 4.7-5' fill='none' stroke='white' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
        box-shadow: 0 0 10px rgba(59,130,246,.45); }
      .dock .d-site input:focus-visible, .dock .d-mem .m-on:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }
      .dock .d-site span { color: rgba(226,236,255,.86); }
      .dock .d-mem summary, .dock .d-plan h4 { color: rgba(147,197,253,.75); }
      .dock .d-mem summary em, .dock .d-plan h4 em { color: rgba(191,219,254,.7); }

      /* Greeting */
      .d-empty { gap: 4px; }
      .d-empty:not([hidden]) > * { animation: riseIn .6s cubic-bezier(.2,.8,.2,1) both; }
      .d-empty > :nth-child(2) { animation-delay: .06s !important; }
      .d-empty > :nth-child(3) { animation-delay: .14s !important; }
      @keyframes riseIn { from { opacity: 0; transform: translateY(8px); } }
      .d-hello { margin: 0; font-size: 14px; font-weight: 500; color: rgba(255,255,255,.62); letter-spacing: .01em; }
      .d-empty h3.d-greet { margin: 2px 0 18px; font-size: 27px; line-height: 1.18; font-weight: 650; letter-spacing: -.015em; color: #fff;
        text-shadow: 0 2px 18px rgba(0,0,0,.6); }
      .dock .chip { background: rgba(255,255,255,.05); border-color: rgba(255,255,255,.12); }
      .dock .chip:hover { background: rgba(96,165,250,.16); border-color: rgba(96,165,250,.5); }

      /* Frosted "Ask anything" pill: darker glass on top, light blue towards the bottom (as in the reference) */
      .dock .compose { padding: 17px 14px 17px 22px; border-radius: 30px; align-items: center; gap: 10px;
        background: linear-gradient(180deg, rgba(255,255,255,.08) 0%, rgba(255,255,255,.11) 42%, rgba(170,210,255,.22) 78%, rgba(200,226,255,.29) 100%);
        border: 1px solid transparent;
        -webkit-backdrop-filter: blur(20px) saturate(1.3); backdrop-filter: blur(20px) saturate(1.3);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.3), inset 0 0 0 1px rgba(255,255,255,.1); }
      .dock .compose:focus-within { border-color: transparent;
        box-shadow: inset 0 1px 0 rgba(255,255,255,.38), inset 0 0 0 1px rgba(255,255,255,.18); }
      .dock .compose textarea { margin: 0; color: #fff; font-size: 15px; }
      .dock .compose textarea::placeholder { color: rgba(255,255,255,.82); }
      /* Send: just the arrow, where the reference has its voice icon */
      .dock .send { width: 30px; height: 30px; background: transparent; color: #fff; box-shadow: none;
        transition: opacity .2s, transform .12s; }
      .dock .send:hover { background: transparent; transform: translateX(2px); }
      .dock .send:disabled { background: transparent; color: #fff; opacity: .7; filter: none; box-shadow: none; }
      .dock .send svg { width: 19px; height: 19px; filter: drop-shadow(0 1px 2px rgba(2,6,23,.35)); }
      .dock .d-working, .dock .d-ask { background: rgba(8,12,28,.55); border-color: rgba(255,255,255,.14);
        -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); }
      .dock .hint { color: rgba(255,255,255,.9); justify-content: center; text-shadow: 0 1px 2px rgba(2,6,23,.35); }
      .dock .hint svg { color: #fff; }
      /* Smaller screens (laptops): tighter spacing and type */
      .dock.compact { font-size: 12.5px; }
      .dock.compact .d-head { padding: 10px 10px 9px 13px; gap: 8px; }
      .dock.compact .d-head .robot { width: 30px; height: 30px; }
      .dock.compact .title { font-size: 13px; }
      .dock.compact .ib { width: 25px; height: 25px; }
      .dock.compact .ib svg { width: 13px; height: 13px; }
      .dock.compact .d-stats { padding: 9px 11px; gap: 6px; }
      .dock.compact .d-stats div { padding: 6px 8px; border-radius: 10px; }
      .dock.compact .d-stats b { font-size: 15px; }
      .dock.compact .d-stats span { font-size: 9.5px; }
      .dock.compact .d-site { margin: 8px 10px 0; padding: 6px 9px; font-size: 11.5px; }
      .dock.compact .d-mem, .dock.compact .d-plan { margin-left: 10px; margin-right: 10px; padding: 6px 10px; }
      .dock.compact .d-body { padding: 12px; }
      .dock.compact .msg { font-size: 12.5px; }
      .dock.compact .d-hello { font-size: 12.5px; }
      .dock.compact .d-empty h3.d-greet { font-size: 21px; margin-bottom: 14px; }
      .dock.compact .chip { height: 26px; padding: 0 10px; font-size: 11.5px; }
      .dock.compact .compose { margin: 0 10px 8px; padding: 13px 10px 13px 18px; border-radius: 26px; }
      .dock.compact .compose textarea { font-size: 13.5px; }
      .dock.compact .send { width: 26px; height: 26px; }
      .dock.compact .d-working, .dock.compact .d-ask { margin: 0 10px 8px; padding: 8px 8px 8px 10px; }
      .dock.compact .hint { font-size: 9.5px; padding: 0 8px 9px; white-space: nowrap; gap: 4px; }
      .dock.compact .d-glow::before { height: 39%; }
      .dock.compact .d-glow::after { height: 12%; }
      @media (prefers-reduced-motion: reduce) {
        .d-glow::before, .d-glow::after, .dock .msg.user, .d-empty:not([hidden]) > * { animation: none; }
      }

      /* Todo list from the planner */
      .d-plan { margin: 10px 12px 0; padding: 10px 12px; border-radius: 14px; background: rgba(255,255,255,.04); border: 1px solid var(--line); }
      .d-plan[hidden] { display: none; }
      .d-plan h4, .d-mem summary { margin: 0 0 6px; font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--muted);
        display: flex; align-items: center; gap: 6px; }
      .d-plan h4 em { font-style: normal; font-weight: 600; color: var(--soft); text-transform: none; letter-spacing: 0; margin-left: auto; }
      .d-plan ol { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 190px; overflow-y: auto; }
      .todo { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; line-height: 18px; color: var(--soft); }
      .todo i { flex: none; width: 16px; height: 16px; margin-top: 1px; border-radius: 50%; border: 1.5px solid rgba(255,255,255,.3);
        display: grid; place-items: center; font: 700 10px/1 system-ui, sans-serif; font-style: normal; color: #fff; }
      .todo.active { color: #fff; font-weight: 600; }
      .todo.active i { border-color: var(--accent); background: rgba(129,140,248,.25); animation: pulse 1.2s ease-in-out infinite; }
      .todo.done { color: var(--muted); }
      .todo.done i { border: 0; background: #10b981; }
      .todo.skipped { color: var(--muted); text-decoration: line-through; }
      .todo .t-text { flex: 1; min-width: 0; }
      .todo .t-res { display: block; font-size: 11.5px; font-weight: 400; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .todo .t-tab { flex: none; padding: 0 6px; border-radius: 6px; font-size: 10.5px; font-weight: 600; color: #c7d2fe; background: rgba(99,102,241,.22); }
      .d-plan .updating { margin-top: 6px; font-size: 11.5px; color: #fbbf24; }

      /* Review mode */
      .ib.review-btn.armed { color: #fff; background: rgba(239,68,68,.35); }
      .d-site { display: flex; align-items: center; gap: 9px; margin: 10px 12px 0; padding: 8px 10px; border-radius: 12px;
        font-size: 13px; color: var(--soft); cursor: pointer; background: rgba(255,255,255,.04); border: 1px solid var(--line); }
      .d-site:hover { border-color: rgba(129,140,248,.5); }
      .d-site input { flex: none; width: 17px; height: 17px; margin: 0; cursor: pointer; accent-color: #6366f1; }
      .d-site span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .d-site b { color: #fff; font-weight: 600; }
      .d-site[hidden] { display: none; }
      .d-review { flex: 1; min-height: 0; display: flex; flex-direction: column; margin: 10px 12px; padding: 12px; border-radius: 16px;
        background: rgba(239,68,68,.07); border: 1px solid rgba(239,68,68,.35); }
      .d-review[hidden] { display: none; }
      .d-review h4 { margin: 0 0 4px; font-size: 14px; color: #fff; }
      .d-review .r-reason { margin: 0 0 8px; font-size: 12px; color: var(--soft); white-space: pre-wrap; }
      .d-review .r-help { margin: 0 0 8px; font-size: 11.5px; color: var(--muted); }
      .d-review .r-counts { display: flex; gap: 8px; margin-bottom: 8px; font-size: 12px; font-weight: 600; }
      .d-review .r-counts span { padding: 3px 8px; border-radius: 999px; }
      .d-review .r-counts .c-m { background: rgba(239,68,68,.22); color: #fecaca; }
      .d-review .r-counts .c-a { background: rgba(16,185,129,.2); color: #a7f3d0; }
      .d-review ul { flex: 1; min-height: 60px; overflow-y: auto; list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
      .r-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 10px; cursor: pointer; font-size: 12.5px;
        background: rgba(255,255,255,.04); border: 1px solid transparent; color: var(--soft); }
      .r-item:hover { border-color: var(--line); }
      .r-item i { flex: none; width: 10px; height: 10px; border-radius: 3px; background: #ef4444; }
      .r-item.allowed i { background: #10b981; }
      .r-item.locked { cursor: not-allowed; opacity: .85; }
      .r-item .r-type { flex: none; padding: 1px 6px; border-radius: 6px; font-size: 10.5px; font-weight: 600; background: rgba(255,255,255,.08); color: var(--muted); }
      .r-item .r-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, Menlo, Consolas, monospace; }
      .r-item .r-state { flex: none; font-size: 11px; color: var(--muted); }
      .d-review .r-empty { font-size: 12px; color: var(--muted); padding: 6px 2px; }
      .d-review .r-check { display: flex; align-items: center; gap: 7px; margin: 0 0 8px; font-size: 12px; color: #fde68a; }
      .d-review .r-check i { width: 8px; height: 8px; border-radius: 50%; background: #fbbf24; animation: pulse 1.2s ease-in-out infinite; }
      .d-review .r-check.off { color: var(--muted); }
      .d-review .r-check.off i { animation: none; background: var(--muted); }
      .d-review .r-check[hidden] { display: none; }
      .d-review .r-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 10px; }
      .d-review .r-actions .btn { height: 32px; font-size: 12.5px; }

      /* Cross-task memory */
      .d-mem { margin: 8px 12px 0; padding: 8px 12px; border-radius: 14px; background: rgba(255,255,255,.03); border: 1px solid var(--line); }
      .d-mem summary { cursor: pointer; margin: 0; list-style: none; }
      .d-mem summary::-webkit-details-marker { display: none; }
      .d-mem[open] summary { margin-bottom: 6px; }
      .d-mem ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 140px; overflow-y: auto; }
      .d-mem li { display: flex; gap: 6px; align-items: flex-start; font-size: 12px; color: var(--soft); }
      .d-mem li span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .d-mem li button, .d-mem .m-row button { flex: none; border: 0; background: none; color: var(--muted); cursor: pointer; padding: 0 2px; font-size: 12px; }
      .d-mem li button:hover { color: #fb7185; }
      .d-mem .m-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 11.5px; color: var(--muted); }
      .d-mem .m-row label { display: flex; align-items: center; gap: 5px; cursor: pointer; }
      .d-mem .m-row .m-clear { margin-left: auto; }
      .d-mem .m-row .m-clear:hover { color: #fb7185; }
      .d-mem .m-empty { font-size: 12px; color: var(--muted); }

      @media (prefers-reduced-motion: reduce) {
        .bubble .gaze, .bubble .float, .bubble .ground, .eye, .island.is-working .look .gaze { animation: none !important; }
        .island, .layer { transition-duration: .01s !important; }
      }
    </style>

    <div class="island mode-pill" role="region" aria-label="PrivSight">
      <div class="layer bubble" role="status">
        <div class="ground"></div>
        <div class="float">${robot('lg')}</div>
        <button class="stop" type="button" title="Stop task" aria-label="Stop task">${ICONS.stop}</button>
        <button class="goal-btn" type="button" title="Change the goal" aria-label="Change the goal">${ICONS.edit}</button>
        <span class="b-prog"></span>
      </div>

      <div class="layer pill">
        ${robot('sm')}
        <textarea rows="1" placeholder="Ask PrivSight to do something on this page…" aria-label="Ask PrivSight"></textarea>
        <div class="tools">
          <button class="ib dock-btn" type="button" title="Open as side panel" aria-label="Open as side panel">${ICONS.dock}</button>
          <button class="ib profile" type="button" title="Saved logins" aria-label="Saved logins">${ICONS.profile}</button>
          <button class="ib dashboard" type="button" title="Privacy dashboard" aria-label="Privacy dashboard">${ICONS.dashboard}</button>
          <button class="ib close" type="button" title="Hide PrivSight" aria-label="Hide PrivSight">${ICONS.close}</button>
        </div>
        <button class="send" type="button" title="Send" aria-label="Send" disabled>${ICONS.send}</button>
      </div>

      <div class="layer card" role="dialog" aria-label="PrivSight">
        <div class="head">
          ${robot('sm')}
          <span class="title">PrivSight</span>
          <span class="spacer"></span>
          <button class="ib new" type="button" title="New task" aria-label="New task">${ICONS.plus}</button>
          <button class="ib dock-btn" type="button" title="Open as side panel" aria-label="Open as side panel">${ICONS.dock}</button>
          <button class="ib profile" type="button" title="Saved logins" aria-label="Saved logins">${ICONS.profile}</button>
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

      <div class="layer dock" role="complementary" aria-label="PrivSight">
        <div class="d-glow" aria-hidden="true"></div>
        <div class="d-head">
          ${robot('look')}
          <div class="d-title">
            <span class="title">PrivSight</span>
            <span class="d-status"><i></i><b>Ready</b></span>
          </div>
          <span class="spacer"></span>
          <button class="ib new" type="button" title="New task" aria-label="New task">${ICONS.plus}</button>
          <button class="ib profile" type="button" title="Saved logins" aria-label="Saved logins">${ICONS.profile}</button>
          <button class="ib dashboard" type="button" title="Privacy dashboard" aria-label="Privacy dashboard">${ICONS.dashboard}</button>
          <button class="ib review-btn" type="button" title="Review before sending (Alt+R)" aria-label="Review before sending">${ICONS.eye}</button>
          <button class="ib float-btn" type="button" title="Shrink to the robot" aria-label="Shrink to the robot">${ICONS.float}</button>
          <button class="ib close" type="button" title="Hide PrivSight" aria-label="Hide PrivSight">${ICONS.close}</button>
        </div>
        <div class="d-stats" aria-label="Privacy this task">
          <div><b class="s-found">0</b><span>Elements scanned</span></div>
          <div><b class="s-rec">0</b><span>Sensitive found</span></div>
          <div class="masked"><b class="s-rem">0</b><span>Masked locally</span></div>
        </div>
        <label class="d-site" title="When on, PrivSight shows you the personal data it found on this site and lets you choose what the AI may see before anything is sent."><input type="checkbox" class="site-on"><span>Let me choose what the AI sees on <b class="site-host"></b></span></label>
        <div class="d-review" hidden>
          <h4>Review before sending</h4>
          <p class="r-reason" hidden></p>
          <p class="r-help">Red items are hidden from the AI. Click an item (here or on the page) to let the AI see it. Select text on the page and press “Redact this” to hide more. 🔒 items can't be shown.</p>
          <div class="r-counts"><span class="c-m"></span><span class="c-a"></span></div>
          <p class="r-check" hidden><i></i><span></span></p>
          <ul></ul>
          <div class="r-actions">
            <button class="btn r-redact" type="button">Redact all</button>
            <button class="btn r-allow" type="button">Allow all</button>
            <button class="btn r-cancel" type="button">Cancel</button>
            <button class="btn primary r-send" type="button">Send to AI</button>
          </div>
        </div>
        <div class="d-plan" hidden><h4>Plan <em></em></h4><ol></ol><div class="updating" hidden>Updating the plan with your change…</div></div>
        <details class="d-mem"><summary>Memory <em></em></summary><ul></ul>
          <div class="m-row"><label><input type="checkbox" class="m-on"> Remember between tasks</label><button type="button" class="m-clear">Clear all</button></div>
        </details>
        <div class="d-body" aria-live="polite">
          <div class="d-empty">
            <p class="d-hello">Hello</p>
            <h3 class="d-greet">How can I help<br>you today?</h3>
            <div class="chips">
              <button class="chip" type="button" data-prompt="Find something on this page">Find something</button>
              <button class="chip" type="button" data-prompt="Fill out this form">Fill a form</button>
              <button class="chip" type="button" data-prompt="Summarize this page">Summarize</button>
            </div>
          </div>
          <div class="d-msgs"></div>
        </div>
        <div class="d-ask"></div>
        <div class="d-working">${robot('look')}<span></span><button class="btn d-stop" type="button">Stop</button></div>
        <div class="compose">
          <textarea rows="1" placeholder="Ask anything…" aria-label="Ask PrivSight"></textarea>
          <button class="send" type="button" title="Send" aria-label="Send" disabled>${ICONS.send}</button>
        </div>
        <div class="hint">${ICONS.shield}Personal data is masked on this device before anything reaches the AI.</div>
      </div>
    </div>`;

  const $ = (sel) => shadow.querySelector(sel);
  const island = $('.island');
  const layers = { pill: $('.pill'), card: $('.card'), bubble: $('.bubble'), dock: $('.dock') };
  const dk = {
    status: $('.d-status'),
    statusText: $('.d-status b'),
    found: $('.s-found'),
    rec: $('.s-rec'),
    rem: $('.s-rem'),
    empty: $('.d-empty'),
    hello: $('.d-hello'),
    msgs: $('.d-msgs'),
    body: $('.d-body'),
    ask: $('.d-ask'),
    working: $('.d-working'),
    workingText: $('.d-working span'),
    compose: $('.dock .compose'),
    input: $('.dock textarea'),
    send: $('.dock .send'),
    newBtn: $('.dock .new'),
    plan: $('.d-plan'),
    planList: $('.d-plan ol'),
    planCount: $('.d-plan h4 em'),
    planUpdating: $('.d-plan .updating'),
    mem: $('.d-mem'),
    memList: $('.d-mem ul'),
    memCount: $('.d-mem summary em'),
    memOn: $('.d-mem .m-on'),
    reviewBtn: $('.dock .review-btn'),
    site: $('.d-site'),
    siteOn: $('.d-site .site-on'),
    siteHost: $('.d-site .site-host'),
    review: $('.d-review'),
    reviewReason: $('.d-review .r-reason'),
    reviewList: $('.d-review ul'),
    reviewMasked: $('.d-review .c-m'),
    reviewAllowed: $('.d-review .c-a'),
    reviewCheck: $('.d-review .r-check'),
    reviewCheckText: $('.d-review .r-check span'),
    reviewSend: $('.d-review .r-send'),
  };
  const DOCK_PLACEHOLDER = dk.input.placeholder;
  const CARD_PLACEHOLDER = $('.card textarea')?.placeholder || '';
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
    goalBtn: $('.goal-btn'),
    prog: $('.b-prog'),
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

  // ── [REDACTED] eyes ─────────────────────────────────────────
  // While working, at random moments the robot's eyes become "[REDACTED]" for a
  // moment, then it goes back to looking around.
  let redacting = false;
  let redactTimer = 0;
  function setRedacting(on) {
    redacting = on;
    island.classList.toggle('redacting', on);
  }
  function scheduleRedact() {
    if (redactTimer || redacting) return;
    redactTimer = setTimeout(() => {
      redactTimer = 0;
      if (state.phase !== 'working' || !visible || document.hidden) { if (state.phase === 'working') scheduleRedact(); return; }
      setRedacting(true);
      redactTimer = setTimeout(() => {
        redactTimer = 0;
        setRedacting(false);
        if (state.phase === 'working') scheduleRedact();
      }, 1800);
    }, 3500 + Math.random() * 6500);
  }
  function stopRedact() {
    clearTimeout(redactTimer);
    redactTimer = 0;
    if (redacting) setRedacting(false);
  }
  cleanups.push(stopRedact);

  // ── Rendering ───────────────────────────────────────────────
  // Side panel whenever it is shown; while the agent works it shrinks to the
  // robot (unless the user opened the panel from the robot to watch / steer).
  function modeFor(s) {
    if (s.phase !== 'working') docked = false;
    if (s.phase === 'working' && !docked) return 'bubble';
    return 'dock';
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
    // A task ending also hands the cursor back, even if the panel was already open
    const changed = next !== mode || (lastPhase === 'working' && state.phase !== 'working');
    lastPhase = state.phase;
    mode = next;
    // Appearing: place it without the morph / slide animation
    island.className = `island mode-${mode}${state.phase === 'working' ? ' is-working' : ''}${redacting ? ' redacting' : ''}${appearing ? ' no-anim' : ''}`;
    if (state.phase === 'working') scheduleRedact(); else stopRedact();
    if (appearing) requestAnimationFrame(() => requestAnimationFrame(() => island.classList.remove('no-anim')));

    if (mode === 'bubble') {
      const prog = planProgress(state.plan);
      ui.prog.textContent = prog ? `${prog.done}/${prog.total}` : '';
      const label = [prog?.current ? `${prog.done}/${prog.total} · ${prog.current}` : '', state.status].filter(Boolean).join(' — ');
      layers.bubble.setAttribute('aria-label', `PrivSight is working${label ? `: ${label}` : ''}`);
      layers.bubble.title = label || 'PrivSight is working';
    } else if (mode === 'card') {
      renderCard();
    } else if (mode === 'dock') {
      renderDock();
    }
    syncDraft();
    layout(!appearing);
    if (changed && mode !== 'bubble') setTimeout(focusInput, 260);
  }

  /** Title + text + buttons for a human-input prompt, appended to `textBox` / `actionBox`. */
  function renderAsk(ask, textBox, actionBox) {
    const title = document.createElement('p');
    title.className = 'ask-title';
    title.textContent = ask.title || 'Your input is needed';
    const text = document.createElement('p');
    text.className = 'ask-text';
    text.textContent = ask.text || '';
    textBox.append(title, text);
    const yesNo = {
      review: [['yes', 'Yes, let me review', true], ['no', 'No, keep it redacted', false]],
      google: [['yes', 'Connect Google Calendar', true], ['no', 'Skip', false]],
      calendar: [['yes', 'Add to calendar', true], ['no', "Don't add", false]],
      // A question in the chat: answered in the text box below, so only Stop here
      question: [['stop', 'Stop', false]],
    }[ask.kind];
    if (ask.kind === 'question') {
      const hint = document.createElement('p');
      hint.className = 'ask-hint';
      hint.textContent = 'Type your answer in the box below. Nothing needs to be filled in on the website.';
      textBox.append(hint);
    }
    if (!yesNo) addFillButton(textBox);

    const buttons = yesNo
      || [['ok', ask.waiting ? 'Waiting for page submission…' : ask.retry ? 'Try again' : 'OK', true], ['stop', 'Stop', false]];
    for (const [answer, label, primary] of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn${primary ? ' primary' : ''}`;
      btn.textContent = label;
      btn.disabled = answer === 'ok' && Boolean(ask.waiting);
      btn.addEventListener('click', () => send({ type: 'ISLAND_ASK', answer }));
      actionBox.append(btn);
    }
  }

  /**
   * "Fill my saved login" on a human-input prompt, shown only when this page has
   * a login form and a saved login for this site (content/credential-autofill.js).
   * Fills only on a real click; the user still presses the site's Sign in.
   */
  function addFillButton(box) {
    const saved = window.PrivSightSavedLogin;
    if (!saved) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn fill';
    btn.hidden = true;
    btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3"/><path d="M16 7l3 3"/><path d="M14 9l2 2"/></svg>';
    const label = document.createElement('span');
    label.textContent = 'Fill my saved login';
    btn.append(label);
    btn.addEventListener('click', async (e) => {
      if (!e.isTrusted || btn.disabled) return;
      btn.disabled = true;
      label.textContent = 'Filling…';
      try { await saved.fill(); } catch (_) {}
      btn.disabled = false;
      label.textContent = 'Fill my saved login';
    });
    box.append(btn);
    saved.available().then((n) => { if (n > 0 && btn.isConnected) btn.hidden = false; }).catch(() => {});
  }

  function renderMessages(container, scroller) {
    const md = window.PrivSightMarkdown;
    container.replaceChildren(...state.messages.map((m) => {
      // Final answers are markdown; rendered without innerHTML (shared/markdown.js)
      // (a failed task's reason comes from the same prompt, so it may be markdown too)
      if (md && (m.kind === 'answer' || m.kind === 'calendar' || (m.kind === 'error' && md.looksLikeMarkdown(m.text)))) {
        const div = document.createElement('div');
        div.className = `msg ${m.role} ${m.kind} md`;
        div.append(md.renderMarkdown(m.text, document));
        return div;
      }
      const p = document.createElement('p');
      p.className = `msg ${m.role}${m.kind ? ` ${m.kind}` : ''}`;
      p.textContent = m.text;
      return p;
    }));
    requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
  }

  function renderCard() {
    const asking = state.phase === 'ask' && state.ask;
    // A chat question (ask_user) keeps the text box: the answer is typed there
    const typing = Boolean(asking) && state.ask.kind === 'question';
    ui.body.replaceChildren();
    ui.actions.replaceChildren();
    ui.compose.hidden = Boolean(asking) && !typing;
    ui.newBtn.hidden = Boolean(asking);
    ui.cardClose.hidden = Boolean(asking);
    ui.hint.hidden = Boolean(asking);
    if (ui.cardInput) ui.cardInput.placeholder = typing ? 'Type your answer…' : CARD_PLACEHOLDER;

    if (asking) renderAsk(state.ask, ui.body, ui.actions);
    else renderMessages(ui.body, ui.body);
  }

  function renderDock() {
    const { phase } = state;
    const asking = phase === 'ask' && state.ask;
    const working = phase === 'working';
    const last = state.messages[state.messages.length - 1];
    const failed = phase === 'done' && last?.kind === 'error';

    const [cls, label] = working ? ['working', 'Working']
      : asking ? ['ask', 'Needs your input']
        : failed ? ['error', 'Something went wrong']
          : phase === 'done' ? ['', 'Done'] : ['', 'Ready'];
    dk.status.className = `d-status ${cls}`;
    dk.statusText.textContent = label;

    const stats = state.stats || {};
    dk.found.textContent = Number(stats.found || 0).toLocaleString();
    dk.rec.textContent = Number(stats.recognized || 0).toLocaleString();
    dk.rem.textContent = Number(stats.removed || 0).toLocaleString();

    dk.body.hidden = false;
    dk.empty.hidden = state.messages.length > 0;
    layers.dock.classList.toggle('has-chat', state.messages.length > 0);
    if (!dk.empty.hidden) {
      const h = new Date().getHours();
      dk.hello.textContent = h >= 5 && h < 12 ? 'Good morning' : h >= 12 && h < 17 ? 'Good afternoon' : 'Good evening';
    }
    renderMessages(dk.msgs, dk.body);

    dk.ask.replaceChildren();
    dk.ask.hidden = !asking;
    if (asking) {
      const actions = document.createElement('div');
      actions.className = 'actions';
      renderAsk(state.ask, dk.ask, actions);
      dk.ask.append(actions);
    }

    dk.working.hidden = !working;
    dk.workingText.textContent = state.status || 'Working on this page…';
    // While working, the box stays open: a message changes the running task's goal
    const typing = Boolean(asking) && state.ask.kind === 'question';
    dk.compose.hidden = Boolean(asking) && !typing;
    dk.input.placeholder = typing ? 'Type your answer…' : working ? 'Change or refine the goal…' : DOCK_PLACEHOLDER;
    dk.newBtn.hidden = working || Boolean(asking);
    $('.float-btn').hidden = !working;

    renderPlan();
    renderMemory();
    renderReview();
  }

  function renderReview() {
    const reviewing = state.phase === 'review' && state.review;
    dk.reviewBtn.classList.toggle('armed', Boolean(state.reviewArmed));
    dk.reviewBtn.title = state.reviewArmed ? 'Review is on for the next step' : 'Review before sending (Alt+R)';
    dk.siteHost.textContent = SITE_HOST;
    dk.site.hidden = !SITE_HOST || reviewing;
    dk.siteOn.checked = (state.reviewSites || []).includes(SITE_HOST);

    dk.review.hidden = !reviewing;
    if (!reviewing) return;
    // The review panel takes the place of the chat while it is open
    dk.body.hidden = true;
    dk.working.hidden = true;
    dk.compose.hidden = true;
    dk.ask.hidden = true;
    dk.plan.hidden = true;
    dk.mem.hidden = true;
    dk.status.className = 'd-status ask';
    dk.statusText.textContent = 'Review before sending';

    const r = state.review;
    dk.reviewReason.hidden = !r.reason;
    dk.reviewReason.textContent = r.reason ? `Agent: ${r.reason}` : '';
    dk.reviewMasked.textContent = `${r.masked || 0} masked`;
    dk.reviewAllowed.textContent = `${r.allowed || 0} allowed`;
    // Names / places come from the name finder: don't send before it has looked
    dk.reviewCheck.hidden = !r.checking && !r.nerUnavailable;
    dk.reviewCheck.classList.toggle('off', !r.checking);
    dk.reviewCheckText.textContent = r.checking
      ? 'Still checking the text for names and places…'
      : 'The name check is unavailable right now, so some names may not be listed.';
    dk.reviewSend.disabled = Boolean(r.checking);
    dk.reviewSend.title = r.checking ? 'Wait until the text check is finished' : '';
    const list = Array.isArray(r.items) ? r.items : [];
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'r-empty';
      empty.textContent = 'Nothing personal found on this page yet. You can still select text and press “Redact this”.';
      dk.reviewList.replaceChildren(empty);
      return;
    }
    dk.reviewList.replaceChildren(...list.map((it) => {
      const li = document.createElement('li');
      li.className = `r-item ${it.state}${it.locked ? ' locked' : ''}`;
      li.title = it.locked ? 'Always hidden from the AI' : it.state === 'allowed' ? 'The AI can see this. Click to mask it.' : 'Masked. Click to let the AI see it.';
      const dot = document.createElement('i');
      const type = document.createElement('span');
      type.className = 'r-type';
      type.textContent = it.typeLabel || it.type;
      const label = document.createElement('span');
      label.className = 'r-label';
      label.textContent = it.label + (it.count > 1 ? ` ×${it.count}` : '');
      const st = document.createElement('span');
      st.className = 'r-state';
      st.textContent = it.locked ? '🔒' : it.state === 'allowed' ? 'visible' : 'masked';
      li.append(dot, type, label, st);
      if (!it.locked) li.addEventListener('click', () => send({ type: 'ISLAND_REVIEW', op: 'toggle', id: it.id }));
      return li;
    }));
  }

  function planProgress(plan) {
    if (!Array.isArray(plan) || !plan.length) return null;
    const done = plan.filter((t) => t.status === 'done' || t.status === 'skipped').length;
    const current = plan.find((t) => t.status === 'active');
    return { done, total: plan.length, current: current ? current.goal : '' };
  }

  function renderPlan() {
    const plan = Array.isArray(state.plan) ? state.plan : [];
    dk.plan.hidden = plan.length === 0;
    const prog = planProgress(plan);
    dk.planCount.textContent = prog ? `${prog.done}/${prog.total}` : '';
    dk.planList.replaceChildren(...plan.map((t) => {
      const li = document.createElement('li');
      li.className = `todo ${t.status || 'pending'}`;
      const mark = document.createElement('i');
      mark.textContent = t.status === 'done' ? '✓' : '';
      const text = document.createElement('span');
      text.className = 't-text';
      text.textContent = t.goal;
      if (t.result && t.status === 'done') {
        const res = document.createElement('span');
        res.className = 't-res';
        res.textContent = t.result;
        res.title = t.result;
        text.append(res);
      }
      li.append(mark, text);
      if (t.tab) {
        const chip = document.createElement('span');
        chip.className = 't-tab';
        chip.textContent = t.tab;
        li.append(chip);
      }
      return li;
    }));
    dk.planUpdating.hidden = !state.pendingUpdate;
  }

  function renderMemory() {
    const mem = state.memory;
    dk.mem.hidden = !mem;
    if (!mem) return;
    const items = Array.isArray(mem.items) ? mem.items : [];
    dk.memCount.textContent = items.length ? `(${items.length})` : '';
    dk.memOn.checked = mem.on !== false;
    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'm-empty';
      empty.textContent = mem.on === false ? 'Memory is off.' : 'Nothing remembered yet. Results and preferences from finished tasks show up here.';
      dk.memList.replaceChildren(empty);
      return;
    }
    dk.memList.replaceChildren(...items.map((m) => {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = m.text;
      const del = document.createElement('button');
      del.type = 'button';
      del.title = 'Forget this';
      del.setAttribute('aria-label', 'Forget this');
      del.textContent = '✕';
      del.addEventListener('click', () => send({ type: 'ISLAND_MEMORY', op: 'remove', id: m.id }));
      li.append(text, del);
      return li;
    }));
  }

  function setDocked(next) {
    docked = Boolean(next);
    render();
  }

  /** Sizes the island to the active layer and places it around the saved centre. */
  function layout(animate = true) {
    if (!visible || !mode) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    island.style.setProperty('--pill-w', `${Math.min(PILL_W, vw - 2 * MARGIN)}px`);
    island.style.setProperty('--card-w', `${Math.min(CARD_W, vw - 2 * MARGIN)}px`);
    // Side panel scales with the screen: full size on big displays, slimmer and tighter on laptops
    const dockW = Math.round(Math.max(300, Math.min(DOCK_W, vw * 0.255)));
    island.style.setProperty('--dock-w', `${Math.min(dockW, vw - 2 * DOCK_GAP)}px`);
    layers.dock.classList.toggle('compact', vw < 1500 || vh < 760);
    island.style.setProperty('--dock-h', `${Math.max(200, vh - 2 * DOCK_GAP)}px`);
    const layer = layers[mode];
    const w = layer.offsetWidth;
    const h = layer.offsetHeight;
    island.style.width = `${w}px`;
    island.style.height = `${h}px`;

    // Docked: pinned to the right edge, full height. Floating: around the saved centre.
    const left = mode === 'dock' ? vw - w - DOCK_GAP : clamp(pos.x * vw - w / 2, MARGIN, vw - w - MARGIN);
    const top = mode === 'dock' ? DOCK_GAP : clamp(pos.y * vh - h / 2, MARGIN, vh - h - MARGIN);
    hs.setProperty('transition', animate && !drag
      ? 'left .45s cubic-bezier(.3,1.25,.5,1), top .45s cubic-bezier(.3,1.25,.5,1)'
      : 'none', 'important');
    hs.setProperty('left', `${Math.round(left)}px`, 'important');
    hs.setProperty('top', `${Math.round(top)}px`, 'important');
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.max(lo, v)));

  // ── Typing & sending ────────────────────────────────────────
  const INPUTS = [[ui.pillInput, ui.pillSend], [ui.cardInput, ui.cardSend], [dk.input, dk.send]];

  function activeInput() {
    if (mode === 'pill') return ui.pillInput;
    if (mode === 'card' && !ui.compose.hidden) return ui.cardInput;
    if (mode === 'dock' && !dk.compose.hidden) return dk.input;
    return null;
  }

  function syncDraft() {
    for (const [input, button] of INPUTS) {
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

  let draftTimer = 0;
  function saveDraft(now = false) {
    clearTimeout(draftTimer);
    const write = () => { try { chrome.storage.local.set({ [DRAFT_KEY]: draft }); } catch (_) {} };
    if (now) write(); else draftTimer = setTimeout(write, 250);
  }

  function submit() {
    const prompt = draft.trim();
    if (!prompt) return;
    if (state.phase === 'ask') {
      // Only a chat question (ask_user) takes a typed answer; the runner shows it
      if (state.ask?.kind !== 'question') return;
      draft = '';
      saveDraft(true);
      state = { ...state, phase: 'working', ask: null };
      render();
      send({ type: 'ISLAND_SUBMIT', prompt });
      return;
    }
    if (state.phase === 'working') {
      // Change the running task's goal; the runner re-plans on the next step
      draft = '';
      saveDraft(true);
      state = { ...state, pendingUpdate: true, messages: [...state.messages, { role: 'user', text: prompt }] };
      render();
      send({ type: 'ISLAND_UPDATE', prompt });
      return;
    }
    draft = '';
    saveDraft(true);
    // Shrink straight away; the runner's state update follows
    state = { ...state, phase: 'working', messages: [...state.messages, { role: 'user', text: prompt }] };
    render();
    send({ type: 'ISLAND_SUBMIT', prompt });
  }

  for (const [input, button] of INPUTS) {
    input.addEventListener('input', () => {
      draft = input.value;
      saveDraft();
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
  shadow.querySelectorAll('.new').forEach((b) => b.addEventListener('click', () => {
    state = { ...state, phase: 'idle', messages: [], ask: null, stats: null };
    render();
    send({ type: 'ISLAND_NEW' });
  }));
  ui.stop.addEventListener('click', () => send({ type: 'ISLAND_STOP' }));
  // Floating bubble: open the side panel to type a goal change
  ui.goalBtn.addEventListener('click', () => { setDocked(true); setTimeout(focusInput, 280); });
  dk.reviewBtn.addEventListener('click', () => send({ type: 'ISLAND_REVIEW_ARM' }));
  dk.siteOn.addEventListener('change', () => send({ type: 'ISLAND_REVIEW_SITE', host: SITE_HOST, on: dk.siteOn.checked }));
  $('.d-review .r-redact').addEventListener('click', () => send({ type: 'ISLAND_REVIEW', op: 'redact_all' }));
  $('.d-review .r-allow').addEventListener('click', () => send({ type: 'ISLAND_REVIEW', op: 'allow_all' }));
  $('.d-review .r-cancel').addEventListener('click', () => send({ type: 'ISLAND_REVIEW', op: 'cancel' }));
  $('.d-review .r-send').addEventListener('click', () => send({ type: 'ISLAND_REVIEW', op: 'send' }));
  dk.memOn.addEventListener('change', () => send({ type: 'ISLAND_MEMORY', op: 'toggle', on: dk.memOn.checked }));
  $('.d-mem .m-clear').addEventListener('click', () => send({ type: 'ISLAND_MEMORY', op: 'clear' }));
  $('.d-stop').addEventListener('click', () => send({ type: 'ISLAND_STOP' }));
  shadow.querySelectorAll('.dock-btn').forEach((b) => b.addEventListener('click', () => setDocked(true)));
  $('.float-btn').addEventListener('click', () => setDocked(false));
  shadow.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => {
    draft = b.dataset.prompt || '';
    submit();
  }));
  // Don't lose the last keystrokes when the page navigates away
  window.addEventListener('pagehide', () => { if (draftTimer) saveDraft(true); });

  function typingHere() {
    return document.visibilityState === 'visible' && document.hasFocus() && Boolean(shadow.activeElement);
  }

  function applyDraft(value) {
    const next = String(value || '');
    if (next === draft) return;
    draft = next;
    if (visible) { syncDraft(); layout(false); }
  }

  // Coming back to this tab: pick up whatever was typed or sent elsewhere
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    try {
      chrome.storage.local.get(DRAFT_KEY, (items) => { if (!chrome.runtime.lastError) applyDraft(items?.[DRAFT_KEY]); });
    } catch (_) { /* extension reloaded */ }
  };
  document.addEventListener('visibilitychange', onVisible);
  cleanups.push(() => document.removeEventListener('visibilitychange', onVisible));

  // Keys typed in the island must not reach the page's own shortcuts
  // (they would see a keystroke on a plain <div> and act on it).
  ['keydown', 'keyup', 'keypress', 'input', 'beforeinput', 'paste', 'copy', 'cut',
    'compositionstart', 'compositionupdate', 'compositionend', 'wheel']
    .forEach((type) => island.addEventListener(type, (e) => e.stopPropagation()));

  // ── Dragging ────────────────────────────────────────────────
  const NO_DRAG = 'textarea, button, .body, a, input';

  island.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || mode === 'dock' || e.target.closest(NO_DRAG)) return;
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
    // Save while dragging too: if the agent opens another page mid-drag, the
    // robot shows up where it is being held instead of jumping back.
    const now = Date.now();
    if (now - (drag.savedAt || 0) > 120) {
      drag.savedAt = now;
      try { chrome.storage.local.set({ [POS_KEY]: pos }); } catch (_) {}
    }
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
    if (area !== 'local') return;
    // Text typed in another tab (ignored only while the user is typing in this one)
    if (changes[DRAFT_KEY] && !typingHere()) applyDraft(changes[DRAFT_KEY].newValue);
    if (!changes[POS_KEY] || drag) return;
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

  chrome.storage.local.get([POS_KEY, DOCK_KEY, DRAFT_KEY], (items) => {
    const saved = !chrome.runtime.lastError && items?.[POS_KEY];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) pos = saved;
    draft = String((!chrome.runtime.lastError && items?.[DRAFT_KEY]) || '');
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
