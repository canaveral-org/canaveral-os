// Finds what a public image must not hold: private keys, access tokens and the
// identity of one machine. logins.mjs finds the passwords.
import { createHash, createPrivateKey } from 'node:crypto';
import { posix } from 'node:path';

// Programs that read keys hold the first line of one, so that alone is no key.
const pem = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----\r?\n(?:[ -~]{0,100}\r?\n){0,4}?[A-Za-z0-9+/=]{40,}\r?\n/g;
// GnuTLS tests itself with these keys. They are public: lib/crypto-selftests-pk.c
// in its source. Each is the SHA-256 of the text of one key, without spaces.
export const published = new Set([
  '0abce0c5fd3b863ee4d881dcc5382b334393868cef4c32e687d87ce334d456b8',
  '24a2416c5abbb67327599619c25906553b849d79cbc413e2a061f12de6718838',
  '30db3ea6d728b88c03c56388f64efb5bfe5e8d0ed3640482108ac79645304e6f',
  '518a21fe5a8a54f8f31d8913c3aa5be433ba94871630b3f85009c146bd3b844e',
  '6d03bbf47115fad00d6f990593a6465ca693d0f6d797721cfc94b0190349b50d',
  '8f642f0351e1761dd3f7d8934a2da0a5eacd7f8a2c0440d8e2bf58ff2a6e847d',
  '9ab6db67523ba6071fdb948b3ce38349ec08fb726f359abbbca33a3a84238ba2',
  'bbe1aa11658d78c055f3d4ea85c76fa05c5728b7ad033122f87ff5948b2a5123',
  'bf552d2ff30b20f0b0ee2bcc357a5ab68dbe899ae09a0071b097bee2d2434332',
  'c780c483da21d36753a9662fc03234d3fda795fe0bad451fbfa01dab43321ac5',
  'cadf1e62661d5d21a7fce2c80b3319022ee366137e4b302a7ea78b7f17d6f599',
  'f287c70b1db074fe73f73bfb1f09a8b0231e0d951d5bfd30a742bcb9de9195ab',
]);
const tokens = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/],
  ['an AWS key', /\bAKIA[A-Z2-7]{16}\b/],
  ['a Slack token', /\bxox[abpr]-[0-9]{10,}-[A-Za-z0-9-]{20,}/],
];
// Files that hold a key or a secret in another form, wherever they are.
const names = /^(?:ssh_host_.+_key|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:key|p12|pfx|jks|keytab)|secring\.gpg|credential\.secret|random-seed|\.netrc|\.git-credentials|\.npmrc|\.env)$/;
const folders = /\/(?:private-keys-v1\.d|(?:etc|usr\/lib|var\/lib)\/credstore(?:\.encrypted)?|\.ssh|\.aws|\.docker)\/|^\/etc\/ssl\/private\//;

function holdsKey(text) {
  return [...text.matchAll(pem)].some(({ index }) => {
    const start = text.indexOf('KEY', index);
    const body = text.slice(text.indexOf('-----', start) + 5).split('-----', 1)[0];
    return !published.has(createHash('sha256').update(body.replace(/\s/g, '')).digest('hex'));
  });
}

// A file that is one key in binary form, without a password.
const isKey = data => data[0] === 0x30 && data.length < 65536 && ['pkcs8', 'pkcs1', 'sec1'].some(type => {
  try { return Boolean(createPrivateKey({ key: data, format: 'der', type })); } catch { return false; }
});

/// Looks at the files of one part of an image. `read` gives the bytes of a file.
/// `builder` is the name of the computer that built it.
export function privateData(entries, read, builder = '') {
  const found = [];
  for (const { path, type } of entries) {
    if (type !== 'file') continue;
    if (names.test(posix.basename(path)) || folders.test(path)) found.push(`Can hold a secret: ${path}`);
    // One character per byte, so that a key inside a program is found as well.
    const data = read(path);
    const text = data.toString('latin1');
    if (holdsKey(text) || isKey(data)) found.push(`Holds a private key: ${path}`);
    for (const [what, pattern] of tokens) if (pattern.test(text)) found.push(`Holds ${what}: ${path}`);
    // A short name, such as "debian", says nothing about a computer.
    if (builder.length >= 8 && text.includes(builder)) found.push(`Names the computer that built it: ${path}`);
    if (path === '/etc/hostname' || (path === '/etc/machine-id' && !/^(?:uninitialized)?\s*$/.test(text))) {
      found.push(`Gives every machine the same identity: ${path}`);
    }
    if (path === '/etc/canaveral-core/config.json' && /"(?:node|installation)_name"/.test(text)) found.push(`Gives every machine the same name: ${path}`);
  }
  return found;
}
