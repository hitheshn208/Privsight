/**
 * PrivSight — cross-task memory (shared/memory-store.js)
 *
 * Small, local-only list of things worth knowing in later tasks: user
 * preferences the planner spotted ("prefers Flipkart") and one-line task
 * results ("compare iphone price -> Flipkart cheaper, 77,999"). Lives in
 * chrome.storage.local; the backend never stores it, it only receives up to
 * five relevant entries with each new task (planner only).
 *
 * Entries come from summaries the agent wrote from already-masked page data,
 * and are scrubbed again here before saving (emails, phone / card / ID
 * numbers) as a second line of defence.
 *
 * Loaded with importScripts() from the service worker.
 */
(function (global) {
  'use strict';

  const KEY = 'privsight-memory';
  const ENABLED_KEY = 'privsight-memory-enabled';
  const MAX_ENTRIES = 50;
  const MAX_TEXT = 240;
  const STOP_WORDS = new Set(('a an the and or of to in on for with at by from is are was were be this that it ' +
    'find search show open get me my i you price prices compare on in vs').split(' '));

  const SCRUBBERS = [
    [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]'],
    [/\b(?:\d[ -]?){13,19}\b/g, '[number]'],             // card-like
    [/(?:\+?\d{1,3}[ -]?)?\b\d{10}\b/g, '[phone]'],        // 10-digit phones
    [/\b\d{4}[ -]\d{4}[ -]\d{4}\b/g, '[id]'],              // Aadhaar-like
    [/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[id]'],                   // PAN-like
  ];

  function scrub(text) {
    let out = String(text || '').replace(/\s+/g, ' ').trim();
    SCRUBBERS.forEach(([re, tag]) => { out = out.replace(re, tag); });
    return out.slice(0, MAX_TEXT);
  }

  function words(text) {
    return new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w)));
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
  }

  async function list() {
    try {
      const stored = await chrome.storage.local.get(KEY);
      return Array.isArray(stored[KEY]) ? stored[KEY] : [];
    } catch (_) {
      return [];
    }
  }

  async function save(entries) {
    await chrome.storage.local.set({ [KEY]: entries.slice(-MAX_ENTRIES) });
  }

  async function isEnabled() {
    try {
      const stored = await chrome.storage.local.get(ENABLED_KEY);
      return stored[ENABLED_KEY] !== false;
    } catch (_) {
      return true;
    }
  }

  async function setEnabled(on) {
    await chrome.storage.local.set({ [ENABLED_KEY]: Boolean(on) });
  }

  /** Up to `limit` entries relevant to this task: preferences first, then same site or shared words. */
  async function pick(task, url, limit = 5) {
    if (!(await isEnabled())) return [];
    const entries = await list();
    const host = hostOf(url);
    const taskWords = words(task);
    const scored = entries.map((e, i) => {
      let score = 0;
      if (e.kind === 'pref') score += 2;
      if (host && e.host === host) score += 2;
      words(e.text).forEach((w) => { if (taskWords.has(w)) score += 1; });
      return { e, score, i };
    }).filter((x) => x.score >= 2);
    scored.sort((a, b) => b.score - a.score || b.i - a.i);
    return scored.slice(0, limit).map((x) => x.e.text);
  }

  /** Saves `remember` lines from a finished task. Lines starting "preference:" are kept as preferences. */
  async function add(lines, url) {
    if (!(await isEnabled()) || !Array.isArray(lines) || !lines.length) return;
    const entries = await list();
    const host = hostOf(url);
    lines.forEach((line) => {
      const raw = String(line || '');
      const isPref = /^preference:/i.test(raw);
      const text = scrub(isPref ? raw.replace(/^preference:\s*/i, 'preference: ') : raw);
      if (!text) return;
      const dup = entries.findIndex((e) => e.text.toLowerCase() === text.toLowerCase());
      if (dup >= 0) entries.splice(dup, 1);   // move to the end (most recent)
      entries.push({
        id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        kind: isPref ? 'pref' : 'result',
        text,
        host,
        ts: Date.now(),
      });
    });
    await save(entries);
  }

  async function remove(id) {
    const entries = await list();
    await save(entries.filter((e) => e.id !== id));
  }

  async function clear() {
    await chrome.storage.local.set({ [KEY]: [] });
  }

  global.PrivSightMemory = { list, pick, add, remove, clear, isEnabled, setEnabled, scrub };
})(typeof self !== 'undefined' ? self : this);
