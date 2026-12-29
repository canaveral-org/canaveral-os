// Finds what a public image must not hold: private keys, access tokens and the
// identity of one machine. logins.mjs finds the passwords.
import { posix } from 'node:path';

// Programs that read keys hold the first line of one, so that alone is no key.
const pem = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----\r?\n(?:[ -~]{0,100}\r?\n){0,4}?[A-Za-z0-9+/=]{40,}\r?\n/;
const tokens = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/],
  ['an AWS key', /\bAKIA[A-Z2-7]{16}\b/],
  ['a Slack token', /\bxox[abpr]-[0-9]{10,}-[A-Za-z0-9-]{20,}/],
];
// Files that hold a key or a secret in another form, wherever they are.
const names = /^(?:ssh_host_.+_key|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:key|p12|pfx|jks|keytab)|secring\.gpg|credential\.secret|random-seed|\.netrc|\.git-credentials|\.npmrc|\.env)$/;
const folders = /\/(?:private-keys-v1\.d|(?:etc|usr\/lib|var\/lib)\/credstore(?:\.encrypted)?|\.ssh|\.aws|\.docker)\/|^\/etc\/ssl\/private\//;

/// Looks at the files of one part of an image. `read` gives the bytes of a file.
/// `builder` is the name of the computer that built it.
export function privateData(entries, read, builder = '') {
  const found = [];
  for (const { path, type } of entries) {
    if (type !== 'file') continue;
    if (names.test(posix.basename(path)) || folders.test(path)) found.push(`Can hold a secret: ${path}`);
    // One character per byte, so that a key inside a program is found as well.
    const text = read(path).toString('latin1');
    if (pem.test(text)) found.push(`Holds a private key: ${path}`);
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
