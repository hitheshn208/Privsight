/**
 * PrivSight — placeholder tokens for review mode (shared/placeholders.js)
 *
 * In review mode, masked values reach the backend as stable tokens such as
 * [EMAIL_1]: the same value always gets the same token for the whole task.
 * The token -> real value map lives only in memory (content script during a
 * capture, background runner for the task) -- never in storage, never sent.
 * When the agent acts with a token (type_text "[EMAIL_1]"), the runner swaps
 * the real value in locally just before the action runs.
 *
 * UMD: loaded by content scripts, the service worker and node tests.
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.PrivSightPlaceholders = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // redactor.js kinds -> token type
  const KIND_TO_TYPE = {
    email: 'EMAIL',
    phone: 'PHONE',
    creditCard: 'CARD',
    aadhaar: 'AADHAAR',
    pan: 'PAN',
    ifsc: 'IFSC',
    indianPassport: 'PASSPORT',
    vehicleRegistration: 'VEHICLE',
    ssn: 'SSN',
    jwt: 'TOKEN',
    bearer: 'TOKEN',
    apiKey: 'SECRET',
    username: 'NAME',
    password: 'PASSWORD',
    profile: 'PROFILE',
  };

  const TOKEN_RE = /\[([A-Z][A-Z_]*?)_(\d+)\]/g;

  /** Same value, any spacing / line breaks: one key ("Koramangala\n  Bangalore" = "Koramangala Bangalore"). */
  function normalise(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  /**
   * @param {Array<[string, string]>|Map} [seed] existing token -> value pairs (earlier steps)
   */
  function createPlaceholderMap(seed) {
    const byToken = new Map(seed instanceof Map ? seed : (Array.isArray(seed) ? seed : []));
    const byValue = new Map();
    const counters = {};
    for (const [token, value] of byToken) {
      byValue.set(normalise(value), token);
      const m = /^\[([A-Z_]+)_(\d+)\]$/.exec(token);
      if (m) counters[m[1]] = Math.max(counters[m[1]] || 0, Number(m[2]));
    }
    const added = new Map();

    /**
     * @param {string} kind  redactor kind ("email") or a token type ("NAME", "CUSTOM")
     * @param {string} value the real value
     * @param {Map<string,string>} [termTypes] value -> type for NER / custom terms (kind "entity")
     */
    function tokenFor(kind, value, termTypes) {
      const key = normalise(value);
      if (!key) return '[REDACTED]';
      const existing = byValue.get(key);
      if (existing) return existing;
      let type = KIND_TO_TYPE[kind];
      if (!type && kind === 'entity') type = (termTypes && (termTypes.get(key) || termTypes.get(key.toLowerCase()))) || 'PII';
      if (!type) type = /^[A-Z_]+$/.test(kind) ? kind : 'PII';
      counters[type] = (counters[type] || 0) + 1;
      const token = `[${type}_${counters[type]}]`;
      byToken.set(token, key);
      byValue.set(key, token);
      added.set(token, key);
      return token;
    }

    return {
      tokenFor,
      /** Pairs created since this map was made (to hand back to the runner). */
      added: () => Array.from(added.entries()),
      entries: () => Array.from(byToken.entries()),
      get size() { return byToken.size; },
    };
  }

  /** Replaces known tokens in `text` with their real values; unknown tokens stay as they are. */
  function fillPlaceholders(text, map) {
    if (typeof text !== 'string' || !text || !map || !map.size) return text;
    return text.replace(TOKEN_RE, (token) => (map.has(token) ? map.get(token) : token));
  }

  /** True when `text` contains a token. */
  function hasPlaceholder(text) {
    TOKEN_RE.lastIndex = 0;
    const found = typeof text === 'string' && TOKEN_RE.test(text);
    TOKEN_RE.lastIndex = 0;
    return found;
  }

  /** Masked display value for the review list: never the full value. */
  function maskLabel(type, value) {
    const v = normalise(value);
    if (!v) return '';
    const at = v.indexOf('@');
    if (type === 'EMAIL' && at > 0) {
      const domain = v.slice(at + 1);
      const dot = domain.lastIndexOf('.');
      const tld = dot > 0 ? domain.slice(dot) : '';
      return `${v[0]}•••@${domain[0] || ''}•••${tld}`;
    }
    if (v.length <= 2) return '••';
    if (v.length <= 4) return `${v[0]}•••`;
    return `${v[0]}•••${v[v.length - 1]}`;
  }

  /**
   * The review-mode hooks for one capture (used by agent.js and the tests).
   * @param {object} R  DOMRedactor (content/redactor.js)
   * @param {{allow?: string[], custom?: string[], termTypes?: Array<[string,string]>}} decisions
   *   the user's choices: values to leave visible, extra values to mask, value -> type
   * @param {Array<[string,string]>} [seed] token -> value pairs from earlier steps
   */
  function reviewHooks(R, decisions, seed) {
    const custom = (decisions.custom || []).map(String).filter(Boolean);
    // A value the user masked by hand is never also allowed
    const allow = new Set((decisions.allow || []).map(String).filter((v) => v && !custom.includes(v)));
    const map = createPlaceholderMap(seed || []);
    // Keyed like tokenFor's lookups (any spacing = same value)
    const termTypes = new Map((decisions.termTypes || []).map(([v, t]) => [normalise(v), t]));
    custom.forEach((v) => termTypes.set(normalise(v), 'CUSTOM'));
    const hooks = { allow, token: (kind, value) => map.tokenFor(kind, value, termTypes) };
    // Every value the review showed (masked or allowed): masked ones are caught
    // anywhere they appear (page title, text the scan didn't reach), allowed
    // ones are left alone by `allow`
    const reviewed = [...termTypes.keys()].filter(Boolean);
    const terms = reviewed.length && typeof R.compileTerms === 'function' ? R.compileTerms(reviewed) : null;
    return { custom, allow, map, terms, run: (fn) => R.withReview(hooks, fn) };
  }

  return { createPlaceholderMap, fillPlaceholders, hasPlaceholder, maskLabel, reviewHooks, KIND_TO_TYPE, TOKEN_RE };
});
