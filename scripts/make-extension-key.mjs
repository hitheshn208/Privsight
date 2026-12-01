/**
 * Gives the PrivSight extension a fixed ID (needed for Google OAuth).
 *
 *   node scripts/make-extension-key.mjs
 *
 * - First run: creates an RSA key pair. The private key is saved to
 *   scripts/.keys/privsight-extension.pem (git-ignored; only needed to pack a
 *   .crx later). The PUBLIC key goes into extension/manifest.json as "key".
 * - Every run: prints the extension ID that Chrome will use, for the OAuth
 *   client ("Chrome Extension" type, "Item ID") in Google Cloud.
 *
 * The ID is derived from the public key only, so every machine that loads
 * this manifest unpacked gets the same ID.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'extension', 'manifest.json');
const KEY_DIR = path.join(ROOT, 'scripts', '.keys');
const PEM = path.join(KEY_DIR, 'privsight-extension.pem');

const manifestText = readFileSync(MANIFEST, 'utf8');
const manifest = JSON.parse(manifestText);

let publicDer;
if (manifest.key) {
  publicDer = Buffer.from(manifest.key, 'base64');
  console.log('manifest.json already has a "key"; keeping it.');
} else {
  let privateKey;
  if (existsSync(PEM)) {
    privateKey = createPrivateKey(readFileSync(PEM));
  } else {
    ({ privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 }));
    mkdirSync(KEY_DIR, { recursive: true });
    writeFileSync(PEM, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log(`Private key saved to ${path.relative(ROOT, PEM)} (git-ignored, keep it safe).`);
  }
  publicDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  // Insert "key" right after "version", keeping the file's formatting
  const eol = manifestText.includes('\r\n') ? '\r\n' : '\n';
  const keyLine = `  "key": "${publicDer.toString('base64')}",${eol}`;
  const updated = manifestText.replace(/("version"\s*:\s*"[^"]*",\r?\n)/, `$1${keyLine}`);
  if (updated === manifestText) throw new Error('Could not find "version" in manifest.json');
  writeFileSync(MANIFEST, updated);
  console.log('Added "key" to extension/manifest.json.');
}

// Chrome's extension id: first 32 hex chars of sha256(public key DER), 0-f -> a-p
const id = createHash('sha256').update(publicDer).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
console.log(`\nExtension ID: ${id}`);
console.log('Use it as the "Item ID" of the Chrome Extension OAuth client in Google Cloud.');
