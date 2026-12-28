// Writes the files with which the boot loader makes a firmware without keys
// trust one certificate, and only that:
//
//   node firmware-keys.mjs KEY CERTIFICATE FOLDER
//
// PK decides who may change the keys, KEK who may change the lists of what
// starts, and db is the list of who may sign that. The layout is in the UEFI
// specification: a time, a signature over name, owner, attributes, time and
// content, and the content.
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [key, certificate, folder] = process.argv.slice(2);
if (!folder) throw new Error('Usage: firmware-keys.mjs KEY CERTIFICATE FOLDER');

const guid = text => {
  const parts = text.split('-').map(part => Buffer.from(part, 'hex'));
  return Buffer.concat([...parts.slice(0, 3).map(part => part.reverse()), ...parts.slice(3)]);
};
const numbers = (...pairs) => Buffer.concat(pairs.map(([bytes, value]) => {
  const buffer = Buffer.alloc(bytes);
  buffer.writeUIntLE(value, 0, bytes);
  return buffer;
}));
const global = guid('8be4df61-93ca-11d2-aa0d-00e098032b8c');
const database = guid('d719b2cb-3d3a-4596-a3bc-dad00e67656f');
const x509 = guid('a5c059a1-94e4-4aa7-87b5-ab155c2bf072');
const pkcs7 = guid('4aafd29d-68df-49ee-8aa9-347d375665a7');
const owner = guid('7d0f8c35-0c5c-4b0f-9a51-0c6b6a3f3b51');

const { raw } = new X509Certificate(readFileSync(certificate));
const content = Buffer.concat([x509, numbers([4, 28 + 16 + raw.length], [4, 0], [4, 16 + raw.length]), owner, raw]);
const now = new Date();
const time = numbers([2, now.getUTCFullYear()], [1, now.getUTCMonth() + 1], [1, now.getUTCDate()],
  [1, now.getUTCHours()], [1, now.getUTCMinutes()], [1, now.getUTCSeconds()], [6, 0], [3, 0]);
// Stored, readable at the start and later, and changed only with a signature.
const attributes = numbers([4, 0x27]);

const work = mkdtempSync(join(tmpdir(), 'firmware-keys-'));
try {
  for (const [name, namespace] of [['PK', global], ['KEK', global], ['db', database]]) {
    const signed = join(work, name);
    writeFileSync(signed, Buffer.concat([Buffer.from(name, 'utf16le'), namespace, attributes, time, content]));
    const wrapped = execFileSync('openssl', ['smime', '-sign', '-binary', '-noattr', '-md', 'sha256', '-outform', 'DER',
      '-signer', certificate, '-inkey', key, '-in', signed]);
    // The firmware wants the signature without the 19 bytes that say what it is.
    if (wrapped.readUInt16BE(0) !== 0x3082 || wrapped.readUInt16BE(15) !== 0xa082) throw new Error('Unexpected signature format');
    const signature = wrapped.subarray(19);
    writeFileSync(join(folder, `${name}.auth`), Buffer.concat([time,
      numbers([4, 24 + signature.length], [2, 0x0200], [2, 0x0ef1]), pkcs7, signature, content]));
  }
} finally {
  rmSync(work, { recursive: true });
}
