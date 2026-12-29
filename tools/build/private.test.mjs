import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { privateData, published } from './debian-os/private.mjs';

const look = (path, data = '', builder) => privateData([{ path, type: 'file' }], () => Buffer.from(data), builder);

test('finds keys, tokens and the identity of a machine in a public image', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const plain = rsa.export({ type: 'pkcs8', format: 'pem' });
  const locked = rsa.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' });
  const gpg = `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\n${'lFgE'.repeat(16)}\n-----END PGP PRIVATE KEY BLOCK-----\n`;
  for (const key of [plain, locked, gpg, plain.replaceAll('\n', '\r\n'), `\0\x7fELF${plain}\0`]) {
    assert.match(look('/usr/lib/something', key).join(), /Holds a private key/);
  }
  const der = (key, type) => key.export({ type, format: 'der' });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  for (const key of [der(rsa, 'pkcs8'), der(rsa, 'pkcs1'), der(ec, 'sec1')]) {
    assert.match(look('/usr/lib/canaveral-os/credentials.der', key).join(), /Holds a private key/);
  }
  assert.match(look('/etc/x', `token=ghp_${'a1'.repeat(18)}\n`).join(), /GitHub token/);
  assert.match(look('/etc/x', `AKIA${'ABCD'.repeat(4)}`).join(), /AWS key/);
  for (const path of ['/etc/ssh/ssh_host_ed25519_key', '/usr/lib/boot.key', '/etc/credstore/wifi', '/root/.ssh/config', '/var/lib/systemd/random-seed']) {
    assert.match(look(path).join(), /Can hold a secret/, path);
  }
  assert.match(look('/etc/hostname', 'arctic\n').join(), /same identity/);
  assert.match(look('/etc/machine-id', `${'0a'.repeat(16)}\n`).join(), /same identity/);
  assert.match(look('/etc/canaveral-core/config.json', '{"node_name":"canaveral-os-lab"}').join(), /same name/);
  assert.match(look('/usr/bin/x', 'built on 0123456789ab', '0123456789ab').join(), /computer that built it/);
});

test('accepts public keys, programs that can read keys, and machines without a name', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.deepEqual(look('/etc/ssl/certs/ca-certificates.crt', publicKey.export({ type: 'spki', format: 'pem' })), []);
  assert.deepEqual(look('/usr/lib/x.der', publicKey.export({ type: 'spki', format: 'der' })), []);
  assert.deepEqual(look('/usr/bin/gpg', '-----BEGIN PRIVATE KEY-----\0-----END PRIVATE KEY-----\0'), []);
  assert.deepEqual(look('/usr/bin/x', '-----BEGIN PRIVATE KEY-----\n\0-----END'), []);
  for (const text of ['', '\n', 'uninitialized\n']) assert.deepEqual(look('/etc/machine-id', text), []);
  assert.deepEqual(look('/etc/canaveral-core/config.json', '{}\n'), []);
  assert.deepEqual(look('/etc/x', 'debian', 'debian'), []);
});

test('accepts a published test key, but no other key beside it', () => {
  const make = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const [known, other] = [make(), make()];
  const text = known.split('-----')[2].replace(/\s/g, '');
  published.add(createHash('sha256').update(text).digest('hex'));
  assert.deepEqual(look('/usr/lib/libgnutls.so.30', `\0${known}\0${known}`), []);
  for (const keys of [known + other, other + known, known.replace(text, `${text.slice(0, -1)}A`)]) {
    assert.match(look('/usr/lib/libgnutls.so.30', keys).join(), /Holds a private key/);
  }
});
