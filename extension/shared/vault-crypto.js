/**
 * PrivSight — vault crypto (shared/vault-crypto.js)
 *
 * The saved-logins vault, in plain terms:
 *   passphrase --PBKDF2-SHA256, 600k rounds, random salt--> 256-bit key
 *   each password --AES-GCM-256, fresh random IV--> { iv, data }
 *
 * - The passphrase is never stored. The vault keeps only the salt, the round
 *   count and a small encrypted check value: a wrong passphrase makes AES-GCM
 *   fail on that check value, which is how "wrong passphrase" is detected.
 * - Every password is sealed together with its record id and site ("additional
 *   data"), so a sealed password copied onto another site fails to open.
 * - Only WebCrypto (crypto.subtle); runs in the service worker, extension pages
 *   and node tests.
 *
 * UMD: background (importScripts), extension pages, node tests.
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.PrivSightVaultCrypto = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  const ITERATIONS = 600000;          // OWASP 2023 guidance for PBKDF2-SHA256
  const MIN_ITERATIONS = 100000;      // refuse weaker stored settings (tampering)
  const CHECK_TEXT = 'privsight-vault-ok';
  const CHECK_AAD = 'privsight:check';
  const MIN_LENGTH = 8;

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function b64(bytes) {
    let s = '';
    const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < u.length; i += 1) s += String.fromCharCode(u[i]);
    return btoa(s);
  }

  function unb64(text) {
    const s = atob(String(text || ''));
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i += 1) u[i] = s.charCodeAt(i);
    return u;
  }

  const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

  /** Passphrase -> raw 32-byte key (slow on purpose). */
  async function deriveKeyBytes(passphrase, saltB64, iterations) {
    const base = await subtle.importKey('raw', enc.encode(String(passphrase).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations }, base, 256);
    return new Uint8Array(bits);
  }

  /** Raw key bytes -> AES-GCM key that cannot be exported again. */
  function importKey(raw) {
    return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encrypt(key, text, aad) {
    const iv = randomBytes(12);
    const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad || '') }, key, enc.encode(String(text)));
    return { iv: b64(iv), data: b64(data) };
  }

  /** Throws when the key is wrong or the data / its site was tampered with. */
  async function decrypt(key, box, aad) {
    if (!box || typeof box.iv !== 'string' || typeof box.data !== 'string') throw new Error('Not a sealed value');
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv), additionalData: enc.encode(aad || '') }, key, unb64(box.data));
    return dec.decode(plain);
  }

  /** What a saved password is sealed together with: its record and its site. */
  const recordAad = (record) => `privsight:login:${record.id}:${record.origin}`;

  function checkPassphrase(passphrase) {
    const p = String(passphrase || '');
    if (p.length < MIN_LENGTH) return { ok: false, reason: `Use at least ${MIN_LENGTH} characters.` };
    if (/^(.)\1+$/.test(p)) return { ok: false, reason: 'Do not repeat a single character.' };
    if (/^(?:password|passphrase|12345678|123456789|1234567890|qwertyui|qwerty123|privsight)/i.test(p) && p.length < 14) {
      return { ok: false, reason: 'That passphrase is too easy to guess.' };
    }
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
    const strength = p.length >= 16 || (p.length >= 12 && kinds >= 2) ? 'strong' : kinds >= 3 ? 'good' : 'fair';
    return { ok: true, strength };
  }

  /** New vault: { meta, keyBytes }. meta is safe to store; keyBytes must stay in memory. */
  async function createVault(passphrase, opts = {}) {
    const check = checkPassphrase(passphrase);
    if (!check.ok) throw new Error(check.reason);
    const iterations = opts.iterations || ITERATIONS;
    const salt = b64(randomBytes(16));
    const keyBytes = await deriveKeyBytes(passphrase, salt, iterations);
    const key = await importKey(keyBytes);
    const meta = {
      v: 1,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt },
      check: await encrypt(key, CHECK_TEXT, CHECK_AAD),
      createdAt: Date.now(),
    };
    return { meta, keyBytes };
  }

  /** Key bytes when the passphrase is right, otherwise null. */
  async function openVault(passphrase, meta, opts = {}) {
    if (!meta || meta.v !== 1 || !meta.kdf || meta.kdf.name !== 'PBKDF2' || meta.kdf.hash !== 'SHA-256') return null;
    const iterations = Number(meta.kdf.iterations);
    if (!Number.isInteger(iterations) || iterations < (opts.minIterations || MIN_ITERATIONS)) return null;
    const keyBytes = await deriveKeyBytes(passphrase, meta.kdf.salt, iterations);
    try {
      const text = await decrypt(await importKey(keyBytes), meta.check, CHECK_AAD);
      return text === CHECK_TEXT ? keyBytes : null;
    } catch (_) {
      return null;
    }
  }

  return {
    ITERATIONS, MIN_LENGTH,
    b64, unb64, deriveKeyBytes, importKey, encrypt, decrypt, recordAad,
    checkPassphrase, createVault, openVault,
  };
});
