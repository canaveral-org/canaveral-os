import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verityLayout } from './debian-os/verity.mjs';

const source = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'update-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data = '', mode = 0o644) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
    return path;
  };
  return { dir, write };
}

// Runs the updater of the image with stand-ins for the programs that download,
// check signatures and install.
function machine(t) {
  const { dir, write } = fixture(t);
  write('update', readFileSync(source('mkosi.extra/usr/lib/canaveral-os/update'), 'utf8')
    .replace('. /usr/lib/os-release', 'IMAGE_VERSION=20261227.4').replaceAll('/usr/lib/canaveral-os', './os')
    .replaceAll('/usr/lib/systemd/', './').replaceAll('/var/lib/', './var/').replaceAll('/run/', './run/').replaceAll('/efi/', './efi/'));
  for (const name of readdirSync(source('mkosi.extra/usr/lib/canaveral-os/transfers'))) {
    write(`os/transfers/${name}`, readFileSync(source(`mkosi.extra/usr/lib/canaveral-os/transfers/${name}`)));
  }
  write('os/update-source', readFileSync(source('mkosi.extra/usr/lib/canaveral-os/update-source')));
  for (const [track, folder] of [['dev', 'dev-3'], ['stable', 'stable-1']]) write(`os/tracks/${track}/folder`, `${folder}\n`);
  write('efi/EFI/Linux/canaveral_20261227.4.efi');
  write('mount', '#!/bin/sh\necho "$2" > keys\n', 0o755);
  write('uname', '#!/bin/sh\necho x86_64\n', 0o755);
  write('systemd-pull', '#!/bin/sh\necho "$4" > asked\n[ ! -e problem ] || { cat problem >&2; exit 1; }\ncat list\n', 0o755);
  write('systemd-sysupdate', '#!/bin/sh\necho "$*" > installed\n[ ! -e fails ]\n', 0o755);
  const settings = lines => write('var/canaveral-os/update.conf', lines.join('\n') + '\n');
  const list = (...names) => write('list', names.map(name => `${'0'.repeat(64)}  ${name}\n`).join(''));
  const update = () => {
    rmSync(join(dir, 'installed'), { force: true });
    const { status, stderr } = spawnSync('sh', ['update'], { cwd: dir, encoding: 'utf8', env: { PATH: dir + ':' + process.env.PATH } });
    const installed = join(dir, 'installed');
    return { status, says: stderr, installs: existsSync(installed) ? readFileSync(installed, 'utf8').split(' ').at(-1).trim() : null };
  };
  const refuses = (pattern, status = 1) => {
    const result = update();
    assert.equal(result.status, status, result.says);
    assert.match(result.says, pattern);
    assert.equal(result.installs, null);
  };
  return { dir, write, settings, list, update, refuses, read: name => readFileSync(join(dir, name), 'utf8') };
}
const future = 'expires-2999-01-01';

test('a machine installs the newest release of its own track and architecture', t => {
  const { dir, write, settings, list, update, read } = machine(t);
  settings(['track=dev', 'source=http://10.0.2.2:8080/']);
  list('canaveral-dev_20261227.4.boot-x86-64.efi', 'canaveral-dev_20261227.10.boot-x86-64.efi',
    'canaveral-dev_20261227.9.boot-x86-64.efi', 'canaveral-dev_20261228.1.boot-arm64.efi',
    'canaveral-nightly_20261229.1.boot-x86-64.efi', 'canaveral-dev_20261230.1.root-x86-64.raw', future);
  write('var/canaveral-os/driver-packs/canaveral-network_20261227.4.raw');
  const result = update();
  assert.deepEqual([result.status, result.installs], [0, '20261227.10'], result.says);
  assert.match(result.says, /release 20261227\.10 is installed and starts at the next restart/);
  assert.equal(read('asked'), 'http://10.0.2.2:8080/dev-3/SHA256SUMS\n');
  assert.equal(read('keys'), './os/tracks/dev/keys.gpg\n');
  // Only the driver packs that the machine has. The boot file comes last.
  const definitions = join(dir, 'run/canaveral-os/update/definitions');
  const names = readdirSync(definitions).sort();
  assert.deepEqual(names, ['10-root.transfer', '11-root-verity.transfer', '15-driver-network.transfer', '20-boot.transfer']);
  for (const name of names) {
    const text = readFileSync(join(definitions, name), 'utf8');
    assert.match(text, /^Path=http:\/\/10\.0\.2\.2:8080\/dev-3\/$/m);
    assert.match(text, /^MatchPattern=canaveral-dev_@v\./m);
    assert.doesNotMatch(text, /[{}]|^Verify=/m);
  }
  write('fails');
  assert.match(update().says, /release 20261227\.10 could not be installed/);
});

test('a machine asks the releases of this project unless it knows another server', t => {
  const { settings, list, update, read } = machine(t);
  settings(['track=stable']);
  list('canaveral-stable_20261227.4.boot-x86-64.efi', future);
  assert.equal(update().status, 0);
  assert.equal(read('asked'), 'https://github.com/canaveralorg/canaveral-os/releases/download/stable-1/SHA256SUMS\n');
});

test('a machine refuses lists that do not count for it', t => {
  const { settings, list, write, refuses } = machine(t);
  const newer = 'canaveral-dev_20261228.1.boot-x86-64.efi';
  refuses(/follows no track/, 0);
  settings(['track=beta']);
  refuses(/refused: there is no track named beta/);
  for (const server of ['ftp://10.0.2.2', 'http://10.0.2.2|x', 'http://10.0.2.2/&', 'file:///etc']) {
    settings(['track=dev', `source=${server}`]);
    refuses(/refused: the address of the update server is not valid/);
  }
  settings(['track=dev']);
  list(newer);
  refuses(/refused: the update list has no end date/);
  list(newer, 'expires-2026-12-01', future);
  refuses(/refused: the update list was valid until 2026-12-01/);
  list('canaveral-nightly_20261228.1.boot-x86-64.efi', future);
  refuses(/refused: the update list has no release for the dev track/);
  list('canaveral-dev_20261226.9.boot-x86-64.efi', future);
  refuses(/refused: release 20261226\.9 is older than 20261227\.4/);
  list('canaveral-dev_20261227.4.boot-x86-64.efi', future);
  refuses(/release 20261227\.4 is the newest/, 0);
  list(newer, future);
  write('problem', 'Signature verification failed.\n');
  refuses(/refused: nobody who may publish for the dev track signed the update list/);
  write('problem', 'HTTP request to http://x/SHA256SUMS.gpg failed with code 404.\n');
  refuses(/refused: the update list is not signed/);
  write('problem', 'Could not resolve host\n');
  refuses(/cannot get the update list from https:/);
});

test('a machine keeps the release to go back to until its own has passed the check', t => {
  const { dir, settings, list, write, refuses, update } = machine(t);
  settings(['track=dev']);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  rmSync(join(dir, 'efi/EFI/Linux/canaveral_20261227.4.efi'));
  write('efi/EFI/Linux/canaveral_20261227.4+2-1.efi');
  refuses(/release 20261227\.4 first has to pass its own check/);
  write('efi/EFI/Linux/canaveral_20261227.4.efi');
  assert.equal(update().installs, '20261228.1');
});

test('an update carries only the used part of a slot, all of it with checksums', t => {
  const { write } = fixture(t);
  const slot = (blocks, size) => {
    const raw = Buffer.alloc(size);
    raw.writeUInt32LE(0xe0f5e1e2, 1024);
    raw[1036] = 12;
    raw.writeUInt32LE(blocks, 1060);
    return raw;
  };
  const checksums = (blocks, { version = 1, algorithm = 'sha256', block = 4096 } = {}) => {
    const raw = Buffer.alloc(65536);
    raw.write('verity');
    raw.writeUInt32LE(version, 8);
    raw.write(algorithm, 32);
    raw.writeUInt32LE(block, 64);
    raw.writeUInt32LE(4096, 68);
    raw.writeBigUInt64LE(BigInt(blocks), 72);
    return raw;
  };
  const trim = (root, tree) => {
    const paths = [write('root.raw', root), write('tree.raw', tree)];
    const { status, stderr } = spawnSync('node', [source('lab/trim-slot.mjs'), ...paths], { encoding: 'utf8' });
    return [status, stderr.trim(), ...paths.map(path => statSync(path).size)];
  };
  // 129 blocks need two blocks with checksums, one above them and the header.
  assert.deepEqual(trim(slot(129, 1 << 20), checksums(129)), [0, '', 129 * 4096, 4 * 4096]);
  assert.deepEqual(trim(slot(100, 1 << 20), checksums(128)), [0, '', 128 * 4096, 2 * 4096]);
  assert.match(trim(slot(130, 1 << 20), checksums(129))[1], /The checksums cover 528384 of 532480 bytes/);
  const used = slot(129, 1 << 20);
  used[129 * 4096 + 5] = 1;
  assert.match(trim(used, checksums(129))[1], /has data after 528384 bytes/);
  assert.match(trim(slot(129, 1 << 20), checksums(129).subarray(0, 8192))[1], /shorter/);
  for (const broken of [Buffer.alloc(65536), checksums(9, { version: 0 }), checksums(9, { algorithm: 'sha1' })]) {
    assert.throws(() => verityLayout(write('tree.raw', broken)), /Not a SHA-256 checksum partition/);
  }
  for (const broken of [checksums(0), checksums(9, { block: 0 }), checksums(9, { block: 3000 })]) {
    assert.throws(() => verityLayout(write('tree.raw', broken)), /Damaged checksum partition/);
  }
});
