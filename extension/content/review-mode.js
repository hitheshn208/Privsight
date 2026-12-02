/**
 * PrivSight — Review mode (content/review-mode.js)
 *
 * Opt-in selective redaction. By default every capture is fully redacted
 * (agent.js + redactor.js, unchanged). In review mode the user sees a mask
 * over every detected PII item and every face / QR code on the page and
 * decides what the AI may see:
 *
 *   masked  (red)    -> sent as a placeholder such as [EMAIL_1] / a black box
 *   allowed (green)  -> sent as it is
 *   locked  (red+🔒) -> passwords, card numbers, Aadhaar, OTPs: never unmaskable
 *
 * Detection reuses the existing detectors only: DOMRedactor.findPII (rules),
 * the offscreen NER engine through agent.js (window.__privsightAgent), and
 * faceDetect / qrDetect (faceRedaction.js / qrMask.js).
 *
 * Real values never leave this page: the runner (background) gets masked
 * labels only. On "Send to AI" the masks are removed and agent.js runs the
 * normal full redactor with the user's allow list (window.PrivSightReview
 * .captureOptions), so anything the review never showed is still redacted.
 *
 * Messages (from the runner): REVIEW_START, REVIEW_OP, REVIEW_COMMIT,
 * REVIEW_CANCEL, REVIEW_STATUS, REVIEW_FORGET. To the runner: REVIEW_STATE.
 * Iframes are out of scope (top frame only).
 */
(() => {
  'use strict';

  if (typeof window.__PRIVSIGHT_REVIEW_CLEANUP__ === 'function') {
    try { window.__PRIVSIGHT_REVIEW_CLEANUP__(); } catch (_) {}
  }
  if (window.top !== window || !chrome.runtime?.id) return;

  const HOST_ID = 'privsight-review-host';
  const ISLAND_ID = 'privsight-island';
  const UI_SELECTOR = '#privsight-overlay, #privsight-hint-container, #privsight-island, #privsight-guard-host, '
    + '#privsight-cred-host, #privsight-save-host, #privsight-review-host, .privsight-shell, .llm-hint-badge';
  const SKIP_TAGS = /^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|TEXTAREA|INPUT|SELECT|OPTION)$/;
  const IMAGE_TAGS = /^(?:IMG|VIDEO|CANVAS|PICTURE|SVG|IMAGE)$/;

  // Never unmaskable (the redactor enforces this again for passwords, cards, Aadhaar)
  const LOCKED_TYPES = new Set(['PASSWORD', 'CREDIT_CARD', 'CARD', 'CVV', 'AADHAAR', 'AADHAAR_VID', 'OTP']);
  const TYPE_LABELS = {
    EMAIL: 'Email', PHONE: 'Phone', CREDIT_CARD: 'Card number', CVV: 'Card CVV', AADHAAR: 'Aadhaar', AADHAAR_VID: 'Aadhaar VID',
    PAN: 'PAN', IFSC: 'IFSC', PASSPORT: 'Passport', SSN: 'SSN', JWT: 'Token', API_KEY: 'Secret key', NAME: 'Name',
    LOCATION: 'Location', ORGANIZATION: 'Organisation', PASSWORD: 'Password', OTP: 'One-time code', FACE: 'Face',
    QR: 'QR code', CUSTOM: 'Your selection', PII: 'Personal data',
  };
  // findPII type -> placeholder type used by the redactor's token() (shared/placeholders.js)
  const PLACEHOLDER_TYPE = { CREDIT_CARD: 'CARD', API_KEY: 'SECRET', JWT: 'TOKEN' };

  let active = false;
  let urlKey = currentUrlKey();
  /** id -> item. Text items are grouped by value: one decision covers every occurrence. */
  let items = new Map();
  let nextId = 1;
  let scannedText = new WeakMap();     // text node -> value when scanned
  // The name finder (NER) can be slow to load: while it hasn't answered,
  // text is re-scanned every NER_RETRY_MS so names / places still get masked
  const NER_RETRY_MS = 1500;
  const NER_MAX_TRIES = 8;
  let nerChecking = false;
  let nerTries = 0;
  let nerUnavailable = false;
  // Decisions kept for this document (always-review sites reuse them per URL)
  const decisionsByUrl = new Map();
  let host = null;
  let shadow = null;
  let layer = null;
  let redactBtn = null;
  let observer = null;
  let rafPending = false;
  let wasLocked = false;
  const timers = {};
  const cleanups = [];

  function currentUrlKey() {
    return `${location.origin}${location.pathname}${location.search}`;
  }

  const P = () => (typeof PrivSightPlaceholders !== 'undefined' ? PrivSightPlaceholders : null);
  const agent = () => window.__privsightAgent || null;

  // ── Detection ───────────────────────────────────────────────
  function isOwnUi(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return Boolean(el && el.closest(UI_SELECTOR));
  }

  function nearViewport(rect) {
    const vh = window.innerHeight || document.documentElement.clientHeight;
    return rect.width > 0 && rect.height > 0 && rect.bottom > -vh && rect.top < vh * 2;
  }

  function visibleTextNodes() {
    const root = document.body || document.documentElement;
    const out = [];
    const parentOk = new Map();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue || '';
      if (!/[A-Za-z0-9@]/.test(value)) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      let ok = parentOk.get(parent);
      if (ok === undefined) {
        ok = !SKIP_TAGS.test(parent.tagName) && !isOwnUi(parent) && nearViewport(parent.getBoundingClientRect());
        if (ok) {
          const style = getComputedStyle(parent);
          ok = style.visibility !== 'hidden' && style.display !== 'none';
        }
        parentOk.set(parent, ok);
      }
      if (ok) out.push(node);
    }
    return out;
  }

  function textItemFor(type, value) {
    const key = `${type}|${value}`;
    for (const item of items.values()) {
      if (item.kind === 'text' && item.key === key) return item;
    }
    const locked = LOCKED_TYPES.has(type);
    const item = {
      id: `r${nextId++}`, kind: 'text', key, type, value, locked, state: 'masked', custom: type === 'CUSTOM',
      targets: [],
    };
    items.set(item.id, item);
    return item;
  }

  function addRange(item, node, start, end) {
    try {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      item.targets.push({ range, node });
    } catch (_) { /* node changed under us */ }
  }

  /** Masks rules + NER hits in text nodes not scanned yet (or changed since). */
  async function scanText() {
    const nodes = visibleTextNodes().filter((n) => scannedText.get(n) !== n.nodeValue);
    if (!nodes.length) return false;

    // NER through agent.js (cached per segment, so repeat scans are cheap)
    let terms = [];
    let types = new Map();
    let complete = true;
    try {
      const a = agent();
      if (a) {
        const res = await a.piiTerms(a.collectVisibleSegments());
        terms = (res.terms || []).filter((t) => t && t.length >= 3).sort((x, y) => y.length - x.length);
        types = res.types || new Map();
        complete = res.complete !== false;
      }
    } catch (err) {
      console.warn('[PrivSight Review] NER unavailable, rules only:', err?.message || err);
      complete = false;
    }
    if (!active) return false;
    if (complete) {
      nerChecking = false;
    } else {
      nerChecking = true;
      scheduleNerRetry();
    }

    // Nodes may have changed while NER ran: drop stale ranges for these nodes
    for (const item of items.values()) {
      if (item.kind === 'text') item.targets = item.targets.filter((t) => !nodes.includes(t.node));
    }

    for (const node of nodes) {
      const text = node.nodeValue || '';
      scannedText.set(node, text);
      const taken = [];
      const overlaps = (s, e) => taken.some(([a, b]) => s < b && a < e);
      const take = (type, s, e) => {
        if (e <= s || overlaps(s, e)) return;
        taken.push([s, e]);
        addRange(textItemFor(type, text.slice(s, e).trim() || text.slice(s, e)), node, s, e);
      };
      for (const hit of DOMRedactor.findPII(text)) take(hit.type, hit.start, hit.end);
      for (const term of terms) {
        let from = 0;
        let at;
        while ((at = text.indexOf(term, from)) !== -1) {
          take(String(types.get(term) || 'NAME').toUpperCase(), at, at + term.length);
          from = at + term.length;
        }
      }
    }
    // Custom selections keep masking their value wherever it shows up again
    for (const item of items.values()) {
      if (!item.custom) continue;
      for (const node of nodes) {
        const text = node.nodeValue || '';
        const re = customMatcher(item.value);
        let m;
        while ((m = re.exec(text))) addRange(item, node, m.index, m.index + m[0].length);
      }
    }
    // Groups whose every occurrence disappeared
    for (const [id, item] of items) {
      if (item.kind === 'text' && !item.targets.length && !item.custom) items.delete(id);
    }
    return true;
  }

  /** Where a custom value shows up again on the page: same rules as the redactor (whole words, any spacing). */
  function customMatcher(value) {
    const body = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'gu');
  }

  /** The name finder wasn't ready: scan all visible text again shortly. */
  function scheduleNerRetry() {
    clearTimeout(timers.ner);
    if (nerTries >= NER_MAX_TRIES) {
      nerChecking = false;
      nerUnavailable = true;
      pushState();
      return;
    }
    timers.ner = setTimeout(async () => {
      if (!active) return;
      nerTries += 1;
      scannedText = new WeakMap();   // every visible node again, now with names
      await scanText();
      render();
      pushState();
    }, NER_RETRY_MS);
  }

  /** Password / card / OTP / Aadhaar fields: locked masks over the field itself. */
  function scanFields() {
    const fields = document.querySelectorAll('input, textarea');
    fields.forEach((el) => {
      if (isOwnUi(el) || !nearViewport(el.getBoundingClientRect())) return;
      const type = (el.getAttribute('type') || '').toLowerCase();
      const hints = `${el.name || ''} ${el.id || ''} ${el.getAttribute('autocomplete') || ''}`.toLowerCase();
      let kind = null;
      if (type === 'password' || hints.includes('password')) kind = 'PASSWORD';
      else if (/one-time-code|\botp\b|passcode|verification.?code/.test(hints)) kind = 'OTP';
      else if (/cc-csc|\bcvv\b|\bcvc\b/.test(hints)) kind = 'CVV';
      else if (/cc-number|card.?number|cardno/.test(hints)) kind = 'CREDIT_CARD';
      else if (/aadhaar|aadhar/.test(hints)) kind = 'AADHAAR';
      if (!kind) return;
      for (const item of items.values()) if (item.kind === 'field' && item.el === el) return;
      const item = { id: `r${nextId++}`, kind: 'field', type: kind, el, locked: true, state: 'masked', value: '' };
      items.set(item.id, item);
    });
  }

  function captureVisibleTab() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'CAPTURE_VISIBLE_TAB' }, (resp) => {
          resolve(chrome.runtime.lastError || !resp?.ok ? null : resp.dataUrl);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  const nextFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  /** Faces / QR codes in the viewport, anchored to the element under them. */
  async function scanImages() {
    if (typeof window.faceDetect !== 'function' && typeof window.qrDetect !== 'function') return false;
    // The screenshot must show the page itself: masks, island and lock overlay hidden
    if (host) host.style.setProperty('visibility', 'hidden', 'important');
    agent()?.hideForCapture();
    await nextFrames();
    const dataUrl = await captureVisibleTab();
    agent()?.showAfterCapture();
    if (host) host.style.setProperty('visibility', 'visible', 'important');
    if (!dataUrl || !active) return false;

    const img = await loadImage(dataUrl);
    const scale = img.naturalWidth / (window.innerWidth || 1);
    const [faces, qrs] = await Promise.all([
      typeof window.faceDetect === 'function' ? window.faceDetect(dataUrl, { padding: 6 }) : [],
      typeof window.qrDetect === 'function' ? window.qrDetect(dataUrl) : [],
    ]);
    if (!active) return false;

    let added = false;
    const consider = (type, box) => {
      const rect = { left: box.x / scale, top: box.y / scale, width: box.width / scale, height: box.height / scale };
      for (const item of items.values()) {
        if (item.kind === 'image' && iou(rectOf(item), rect) > 0.3) return; // already masked
      }
      const item = { id: `r${nextId++}`, kind: 'image', type, locked: false, state: 'masked', value: '', anchor: anchorFor(rect) };
      items.set(item.id, item);
      added = true;
    };
    faces.forEach((b) => consider('FACE', b));
    qrs.forEach((b) => consider('QR', b));
    return added;
  }

  /** Ties a viewport rect to the image element under it (fractions), else to the document. */
  function anchorFor(rect) {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (host) host.style.setProperty('display', 'none', 'important');
    let el = document.elementFromPoint(cx, cy);
    if (host) host.style.removeProperty('display');
    while (el && !IMAGE_TAGS.test(el.tagName) && !hasBackgroundImage(el) && el !== document.body) el = el.parentElement;
    if (el && el !== document.body && !isOwnUi(el)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return {
          el,
          fx: (rect.left - r.left) / r.width,
          fy: (rect.top - r.top) / r.height,
          fw: rect.width / r.width,
          fh: rect.height / r.height,
        };
      }
    }
    return { doc: { left: rect.left + scrollX, top: rect.top + scrollY, width: rect.width, height: rect.height } };
  }

  function hasBackgroundImage(el) {
    try {
      return getComputedStyle(el).backgroundImage.startsWith('url(');
    } catch (_) {
      return false;
    }
  }

  /** Current viewport rect of an image / field item. */
  function rectOf(item) {
    if (item.kind === 'field') {
      const r = item.el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    const a = item.anchor;
    if (a.el) {
      if (!a.el.isConnected) return { left: 0, top: 0, width: 0, height: 0 };
      const r = a.el.getBoundingClientRect();
      return { left: r.left + a.fx * r.width, top: r.top + a.fy * r.height, width: a.fw * r.width, height: a.fh * r.height };
    }
    return { left: a.doc.left - scrollX, top: a.doc.top - scrollY, width: a.doc.width, height: a.doc.height };
  }

  function iou(a, b) {
    const x1 = Math.max(a.left, b.left);
    const y1 = Math.max(a.top, b.top);
    const x2 = Math.min(a.left + a.width, b.left + b.width);
    const y2 = Math.min(a.top + a.height, b.top + b.height);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const union = a.width * a.height + b.width * b.height - inter;
    return union > 0 ? inter / union : 0;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  // ── Mask layer ──────────────────────────────────────────────
  const STYLE = `
    :host { all: initial; }
    .layer { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
    .m { position: fixed; box-sizing: border-box; pointer-events: auto; cursor: pointer; border-radius: 3px;
      transition: background-color .12s, border-color .12s; }
    .m.text { background: rgba(239,68,68,.92); border: 1px solid #b91c1c; }
    .m.text.allowed { background: rgba(16,185,129,.16); border: 2px solid #10b981; }
    .m.img { border: 3px solid #ef4444; -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); background: rgba(239,68,68,.12); }
    .m.img.allowed { border-color: #10b981; -webkit-backdrop-filter: none; backdrop-filter: none; background: rgba(16,185,129,.08); }
    .m.field { background: rgba(239,68,68,.85); border: 2px solid #b91c1c; }
    .m.locked { cursor: not-allowed; }
    .m.locked::after { content: '🔒'; position: absolute; right: 2px; top: 50%; transform: translateY(-50%); font-size: 11px; line-height: 1; }
    .m:hover { outline: 2px solid #fff; outline-offset: 1px; }
    .redact { position: fixed; z-index: 2; pointer-events: auto; padding: 6px 10px; border-radius: 10px; border: 0; cursor: pointer;
      font: 600 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; background: #ef4444;
      box-shadow: 0 6px 18px rgba(0,0,0,.35); }
    .redact[hidden] { display: none; }
    .banner { position: fixed; left: 50%; top: 10px; transform: translateX(-50%); pointer-events: none; padding: 7px 14px; border-radius: 999px;
      font: 600 12.5px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; background: rgba(15,17,28,.9);
      box-shadow: 0 6px 18px rgba(0,0,0,.35); }
  `;

  function ensureLayer() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'false');
    host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;'
      + 'display:block!important;visibility:visible!important;opacity:1!important;margin:0!important;padding:0!important;border:0!important;';
    shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>${STYLE}</style><div class="layer"></div>`
      + '<div class="banner">Review mode: click a red mask to let the AI see it · select text and press “Redact this” to hide more</div>'
      + '<button class="redact" type="button" hidden>Redact this</button>';
    layer = shadow.querySelector('.layer');
    redactBtn = shadow.querySelector('.redact');
    redactBtn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    redactBtn.addEventListener('click', onRedactSelection);
    // Below the island in DOM order so the island stays on top
    const island = document.getElementById(ISLAND_ID);
    const parent = document.documentElement;
    if (island && island.parentNode === parent) parent.insertBefore(host, island);
    else parent.appendChild(host);
  }

  function removeLayer() {
    if (host) host.remove();
    host = null;
    shadow = null;
    layer = null;
    redactBtn = null;
  }

  function scheduleRender() {
    if (rafPending || !active) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      render();
    });
  }

  function render() {
    if (!active || !layer) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const frag = document.createDocumentFragment();
    const box = (item, r, cls) => {
      if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return;
      const d = document.createElement('div');
      d.className = `m ${cls}${item.state === 'allowed' ? ' allowed' : ''}${item.locked ? ' locked' : ''}`;
      d.dataset.id = item.id;
      d.style.left = `${r.left - 1}px`;
      d.style.top = `${r.top - 1}px`;
      d.style.width = `${r.width + 2}px`;
      d.style.height = `${r.height + 2}px`;
      d.title = item.locked
        ? `${TYPE_LABELS[item.type] || item.type}: always hidden from the AI`
        : item.state === 'allowed' ? 'The AI can see this. Click to mask it again.' : 'Masked. Click to let the AI see this.';
      frag.append(d);
    };
    for (const item of items.values()) {
      if (item.kind === 'text') {
        for (const t of item.targets) {
          if (!t.node.isConnected) continue;
          for (const r of t.range.getClientRects()) box(item, r, 'text');
        }
      } else {
        const r = rectOf(item);
        box(item, { ...r, right: r.left + r.width, bottom: r.top + r.height }, item.kind === 'field' ? 'field' : 'img');
      }
    }
    layer.replaceChildren(frag);
  }

  function onLayerClick(e) {
    const m = e.target?.closest?.('.m');
    if (!m) return;
    // Never let the click reach the link / button under the mask
    e.preventDefault();
    e.stopPropagation();
    toggle(m.dataset.id);
  }

  // While review mode is on, clicks on the page must not navigate or submit
  function guardClick(e) {
    if (!active || !e.isTrusted) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (host && path.includes(host)) return;
    const island = document.getElementById(ISLAND_ID);
    if (island && path.includes(island)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // ── "Redact this" for text the detector missed ──────────────
  function onSelectionDone() {
    if (!active || !redactBtn) return;
    clearTimeout(timers.sel);
    timers.sel = setTimeout(() => {
      const sel = window.getSelection();
      const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
      // Offered only for selections that can really be masked when sending
      if (!text || text.length > 200 || isOwnUi(sel.anchorNode) || !sel.rangeCount || !selectedPieces(sel.getRangeAt(0)).length) {
        redactBtn.hidden = true;
        return;
      }
      const rects = sel.getRangeAt(0).getClientRects();
      const last = rects[rects.length - 1];
      if (!last) { redactBtn.hidden = true; return; }
      redactBtn.style.left = `${Math.min(window.innerWidth - 110, Math.max(8, last.right + 6))}px`;
      redactBtn.style.top = `${Math.min(window.innerHeight - 36, Math.max(8, last.bottom + 6))}px`;
      redactBtn.hidden = false;
    }, 60);
  }

  // The redactor matches custom values per text node, as whole words, from 3
  // characters (DOMRedactor.compileTerms). A selection is therefore stored the
  // same way, or it would look masked here and still reach the AI.
  const MIN_CUSTOM = 3;
  const isWordChar = (ch) => Boolean(ch) && /[\p{L}\p{N}]/u.test(ch);
  const cleanValue = (s) => s.replace(/\s+/g, ' ').trim();

  /** The selected part of every text node in `range`, widened to whole words. */
  function selectedPieces(range) {
    const nodes = [];
    const root = range.commonAncestorContainer;
    if (root.nodeType === Node.TEXT_NODE) {
      nodes.push(root);
    } else {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        if (range.intersectsNode(n) && !isOwnUi(n) && !(n.parentElement && SKIP_TAGS.test(n.parentElement.tagName))) nodes.push(n);
      }
    }
    const pieces = [];
    for (const node of nodes) {
      const text = node.nodeValue || '';
      let start = node === range.startContainer ? range.startOffset : 0;
      let end = node === range.endContainer ? range.endOffset : text.length;
      // Whole words only: a part of a word would never be matched when sending
      while (start > 0 && isWordChar(text[start - 1]) && isWordChar(text[start])) start -= 1;
      while (end < text.length && isWordChar(text[end]) && isWordChar(text[end - 1])) end += 1;
      // Trim spaces so the on-page mask fits the words
      while (start < end && /\s/.test(text[start])) start += 1;
      while (end > start && /\s/.test(text[end - 1])) end -= 1;
      const value = cleanValue(text.slice(start, end));
      if (value.length >= MIN_CUSTOM && /[\p{L}\p{N}]/u.test(value)) pieces.push({ node, start, end, value });
    }
    return pieces;
  }

  function onRedactSelection(e) {
    e.preventDefault();
    e.stopPropagation();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    // One custom value per text node: "Koramangala <b>Bangalore</b>" is stored
    // as "Koramangala" and "Bangalore", each matched where it actually is
    const pieces = selectedPieces(sel.getRangeAt(0));
    if (!pieces.length) return;
    for (const p of pieces) {
      const item = textItemFor('CUSTOM', p.value);
      item.custom = true;
      item.state = 'masked';
      addRange(item, p.node, p.start, p.end);
    }
    sel.removeAllRanges();
    redactBtn.hidden = true;
    render();
    pushState();
  }

  // ── Decisions ───────────────────────────────────────────────
  function toggle(id) {
    const item = items.get(id);
    if (!item || item.locked) return;
    item.state = item.state === 'masked' ? 'allowed' : 'masked';
    render();
    pushState();
  }

  function setAll(state) {
    for (const item of items.values()) if (!item.locked) item.state = state;
    render();
    pushState();
  }

  function itemLabel(item) {
    if (item.kind === 'image') {
      const n = [...items.values()].filter((i) => i.type === item.type).indexOf(item) + 1;
      return `${TYPE_LABELS[item.type]} ${n}`;
    }
    if (item.locked || !item.value) return TYPE_LABELS[item.type] || item.type;
    const p = P();
    return p ? p.maskLabel(item.type, item.value) : '•••';
  }

  /** What the runner and island see: masked labels only, never values. */
  function publicState() {
    const list = [...items.values()].map((item) => ({
      id: item.id,
      type: item.type,
      typeLabel: TYPE_LABELS[item.type] || item.type,
      label: itemLabel(item),
      state: item.state,
      locked: item.locked,
      count: item.kind === 'text' ? item.targets.length : 1,
    }));
    const allowed = list.filter((i) => i.state === 'allowed').length;
    return { url: urlKey, items: list, masked: list.length - allowed, allowed, checking: nerChecking, nerUnavailable };
  }

  function pushState() {
    clearTimeout(timers.push);
    timers.push = setTimeout(() => {
      try {
        chrome.runtime.sendMessage({ type: 'REVIEW_STATE', state: publicState() }, () => void chrome.runtime.lastError);
      } catch (_) { /* extension reloaded */ }
    }, 40);
  }

  /** Freezes the current choices for this URL (real values stay in this page). */
  function snapshotDecisions() {
    const allow = new Set();
    const custom = [];
    const termTypes = [];
    const allowedBoxes = [];
    const maskedBoxes = [];
    for (const item of items.values()) {
      if (item.kind === 'text') {
        if (item.custom) {
          if (item.state === 'masked') custom.push(item.value);
          continue;
        }
        termTypes.push([item.value, PLACEHOLDER_TYPE[item.type] || item.type]);
        if (item.state === 'allowed' && !item.locked) {
          allow.add(item.value);
          allow.add(item.value.toLowerCase());
          // Names: their single words are terms too ("Priya" elsewhere on the page)
          if (item.type === 'NAME') item.value.split(/\s+/).forEach((w) => { if (w.length >= 3) allow.add(w); });
        }
      } else if (item.kind === 'image') {
        (item.state === 'allowed' ? allowedBoxes : maskedBoxes).push(item.anchor);
      }
    }
    return { allow: [...allow], custom, termTypes, allowedAnchors: allowedBoxes, maskedAnchors: maskedBoxes };
  }

  function anchorRect(anchor) {
    return rectOf({ kind: 'image', anchor });
  }

  // ── Lifecycle ───────────────────────────────────────────────
  async function start() {
    if (active) return publicState();
    active = true;
    urlKey = currentUrlKey();
    items = new Map();
    nextId = 1;
    scannedText = new WeakMap();
    nerChecking = false;
    nerTries = 0;
    nerUnavailable = false;
    ensureLayer();
    const a = agent();
    wasLocked = Boolean(a?.isLocked?.());
    a?.setInteractive(true);    // the lock would swallow the user's clicks

    layer.addEventListener('click', onLayerClick);
    layer.addEventListener('mousedown', stopIfMask, true);
    layer.addEventListener('pointerdown', stopIfMask, true);
    document.addEventListener('click', guardClick, true);
    document.addEventListener('auxclick', guardClick, true);
    document.addEventListener('mouseup', onSelectionDone, true);
    document.addEventListener('keyup', onSelectionDone, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    observer = new MutationObserver(onMutation);
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });

    scanFields();
    await scanText();
    render();
    pushState();
    // Faces / QR need a screenshot and the face model. With text to review
    // they appear as they arrive; with none, wait for them (up to 5 s) so the
    // runner can skip review on a page that has nothing to redact.
    const images = scanImages().then((added) => { if (added) { render(); pushState(); } }).catch(() => {});
    if (!items.size && !nerChecking) await Promise.race([images, new Promise((r) => setTimeout(r, 5000))]);
    return publicState();
  }

  function stopIfMask(e) {
    if (e.target?.closest?.('.m')) e.stopPropagation();
  }

  function stop() {
    if (!active) return;
    active = false;
    Object.values(timers).forEach((t) => clearTimeout(t));
    observer?.disconnect();
    observer = null;
    document.removeEventListener('click', guardClick, true);
    document.removeEventListener('auxclick', guardClick, true);
    document.removeEventListener('mouseup', onSelectionDone, true);
    document.removeEventListener('keyup', onSelectionDone, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
    removeLayer();
    if (wasLocked) agent()?.setInteractive(false);
    items = new Map();
  }

  function onScroll() {
    scheduleRender();
    if (redactBtn) redactBtn.hidden = true;
    clearTimeout(timers.scrollText);
    timers.scrollText = setTimeout(() => rescanText(), 400);
    clearTimeout(timers.scrollImg);
    timers.scrollImg = setTimeout(() => rescanImages(), 800);
  }

  function onResize() {
    scheduleRender();
  }

  function onMutation(records) {
    if (!active) return;
    if (records.every((r) => isOwnUi(r.target))) return;
    scheduleRender();
    clearTimeout(timers.mutText);
    timers.mutText = setTimeout(() => rescanText(), 400);
    if (records.some((r) => [...r.addedNodes].some((n) => n.nodeType === 1 && (IMAGE_TAGS.test(n.tagName) || n.querySelector?.('img, video, canvas'))))) {
      clearTimeout(timers.mutImg);
      timers.mutImg = setTimeout(() => rescanImages(), 1000);
    }
  }

  async function rescanText() {
    if (!active) return;
    scanFields();
    // New content starts masked (new items default to 'masked')
    if (await scanText()) { render(); pushState(); }
  }

  async function rescanImages() {
    if (!active) return;
    if (await scanImages()) { render(); pushState(); }
  }

  // ── Screenshot for "Send to AI" ─────────────────────────────
  /**
   * Blacks out every face / QR code in the screenshot except the ones the
   * user allowed (same black boxes as default mode). Detection runs again on
   * this exact screenshot, so anything new is hidden too; boxes the user
   * masked are hidden even if the detector misses them this time.
   */
  async function redactScreenshot(dataUrl, decisions) {
    const img = await loadImage(dataUrl);
    const scale = img.naturalWidth / (window.innerWidth || 1);
    const toPx = (r) => ({ left: r.left * scale, top: r.top * scale, width: r.width * scale, height: r.height * scale });
    const allowed = (decisions?.allowedAnchors || []).map((a) => toPx(anchorRect(a)));
    const masked = (decisions?.maskedAnchors || []).map((a) => toPx(anchorRect(a)));
    const [faces, qrs] = await Promise.all([
      typeof window.faceDetect === 'function' ? window.faceDetect(dataUrl, { padding: 6 }) : [],
      typeof window.qrDetect === 'function' ? window.qrDetect(dataUrl) : [],
    ]);
    const detected = [...faces, ...qrs].map((b) => ({ left: b.x, top: b.y, width: b.width, height: b.height }));
    const toHide = [
      ...detected.filter((d) => !allowed.some((a) => iou(a, d) > 0.3)),
      ...masked,
    ].filter((r) => r.width > 0 && r.height > 0);
    return blackOutBoxes(img, toHide);
  }

  /** Solid black boxes: the same look as the default face / QR redaction. */
  function blackOutBoxes(img, boxes) {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    ctx.fillStyle = '#000000';
    for (const b of boxes) {
      const x = Math.max(0, Math.floor(b.left));
      const y = Math.max(0, Math.floor(b.top));
      const w = Math.min(canvas.width - x, Math.ceil(b.width));
      const h = Math.min(canvas.height - y, Math.ceil(b.height));
      if (w > 0 && h > 0) ctx.fillRect(x, y, w, h);
    }
    return canvas.toDataURL('image/png');
  }

  // ── Public API (agent.js) ───────────────────────────────────
  window.PrivSightReview = {
    /** Choices for the current URL, or null when there are none (= full redaction). */
    captureOptions() {
      const d = decisionsByUrl.get(currentUrlKey());
      return d ? { ...d, allow: d.allow.slice(), custom: d.custom.slice() } : null;
    },
    redactScreenshot,
    isActive: () => active,
  };

  // ── Messages from the runner ────────────────────────────────
  function onMessage(message, _sender, sendResponse) {
    const type = message && message.type;
    if (typeof type !== 'string' || !type.startsWith('REVIEW_')) return false;
    switch (type) {
      case 'REVIEW_START':
        start().then((state) => sendResponse({ ok: true, state })).catch((err) => {
          stop();
          sendResponse({ ok: false, error: err?.message || String(err) });
        });
        return true;
      case 'REVIEW_OP':
        if (message.op === 'toggle') toggle(String(message.id || ''));
        else if (message.op === 'allow_all') setAll('allowed');
        else if (message.op === 'redact_all') setAll('masked');
        sendResponse({ ok: true, state: active ? publicState() : null });
        return false;
      case 'REVIEW_COMMIT':
        // Choices frozen for this URL; masks removed so the page (and the
        // screenshot taken next) looks normal again
        if (active) decisionsByUrl.set(urlKey, snapshotDecisions());
        stop();
        sendResponse({ ok: true });
        return false;
      case 'REVIEW_CANCEL':
        stop();
        sendResponse({ ok: true });
        return false;
      case 'REVIEW_STATUS':
        sendResponse({ ok: true, hasDecisions: decisionsByUrl.has(currentUrlKey()), active });
        return false;
      case 'REVIEW_FORGET':
        if (message.all) decisionsByUrl.clear();
        else decisionsByUrl.delete(currentUrlKey());
        sendResponse({ ok: true });
        return false;
      default:
        return false;
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);
  cleanups.push(() => chrome.runtime.onMessage.removeListener(onMessage));

  // Layer clicks are wired once the layer exists (ensureLayer is called by start)
  window.__PRIVSIGHT_REVIEW_CLEANUP__ = () => {
    stop();
    decisionsByUrl.clear();
    cleanups.forEach((fn) => { try { fn(); } catch (_) {} });
  };
  window.addEventListener('pagehide', () => { stop(); decisionsByUrl.clear(); });
})();
