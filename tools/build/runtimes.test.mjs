import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const sum = text => createHash('sha256').update(text).digest('hex');
// The shell of the image, where the computer has it.
const shell = ['/bin/dash', '/usr/bin/dash'].find(existsSync) ?? 'sh';
const KEY = 'AAAABBBBCCCCDDDD', PRINT = `111122223333444455556666${KEY}`;
const good = [`NEWSIG`, `GOODSIG ${KEY} dev`, `VALIDSIG ${PRINT} 2026-12-30 0 0 4 0 22 8 00 ${PRINT}`];

// Runs the script of the image in a folder, with stand-ins for the programs that
// download, check signatures, look into an image and start services.
function machine(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'runtimes-test-')));
  const store = join(dir, 'var/lib/canaveral-os/runtimes');
  // A disk that the machine cannot write to. Root can always write to these.
  const writable = on => {
    if (!existsSync(store)) return;
    for (const path of ['.', ...readdirSync(store, { recursive: true })]) {
      if (lstatSync(join(store, path)).isSymbolicLink()) continue;
      const folder = lstatSync(join(store, path)).isDirectory();
      chmodSync(join(store, path), (on ? 0o600 : 0o400) | (folder ? 0o100 : 0));
    }
  };
  t.after(() => { writable(true); rmSync(dir, { recursive: true, force: true }); });
  const write = (name, data = '', mode = 0o644) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
  };
  const read = name => readFileSync(join(dir, name), 'utf8');
  for (const name of ['runtimes', 'request-restart']) {
    write(`usr/lib/canaveral-os/${name}`, `#!${shell}\n` + readFileSync(source(`mkosi.extra/usr/lib/canaveral-os/${name}`), 'utf8')
      .replace(/(?<![\w}])\/(?=(?:usr|var|run|efi|proc)\/)/g, `${dir}/`), 0o755);
  }
  write('usr/lib/canaveral-os/runtime-image', '#!/bin/sh\n[ "$(cat "$4")" = "$1 $2 $3" ]\n', 0o755);
  write('usr/lib/canaveral-os/tracks/dev/folder', 'dev-1\n');
  write('usr/lib/canaveral-os/update-source', 'http://lab\n');
  write('usr/lib/systemd/systemd-pull', `#!/bin/sh\necho "\${4##*/}" >> ${dir}/asked\n[ ! -e ${dir}/swap ] || sh ${dir}/swap\ncat "${dir}/server/\${4##*/}"\n`, 0o755);
  mkdirSync(join(dir, 'run'));
  write('proc/cmdline', 'ro\n');
  write('var/lib/canaveral-os/update.conf', 'track=dev\n');
  // A signature here is the checksum of its list, and then what gpg says about it.
  write('bin/gpg', `#!/bin/sh
for last; do before=$list; list=$last; done
[ "$(sed -n 1p "$before")" = "$(sha256sum < "$list" | cut -d ' ' -f 1)" ] || exit 1
sed '1d; s/^/[GNUPG:] /' "$before"
[ ! -e ${dir}/after-check ] || sh ${dir}/after-check
`, 0o755);
  for (const name of ['flock', 'sync']) write(`bin/${name}`, '#!/bin/sh\n', 0o755);
  write('bin/uname', '#!/bin/sh\necho x86_64\n', 0o755);
  write('bin/timeout', '#!/bin/sh\n[ "$1" != -k ] || shift 2\nshift\nexec "$@"\n', 0o755);
  write('bin/systemctl', `#!/bin/sh\n[ "$1" != -q ] || exit 1\necho "$*" >> ${dir}/asked-systemd\n`, 0o755);
  if (process.platform === 'darwin') write('bin/mv', '#!/bin/sh\n[ "$1" != -Tf ] || { shift; set -- -hf "$@"; }\nexec /bin/mv "$@"\n', 0o755);

  const name = (version, id, type) => `canaveral-dev_${version}.runtime-${id}-x86-64.${type}`;
  // Every release here has the ids that it names, and each has a file.
  const publish = (releases, { says = good, expires = '2999-01-01' } = {}) => {
    let list = `${sum('')}  expires-${expires}\n`;
    for (const [version, ids] of Object.entries(releases)) for (const id of ids) {
      for (const [type, text] of [['raw', `${id} ${version} x86-64\n`], ['json', `{"id":"${id}"}\n`]]) {
        write(`server/${name(version, id, type)}`, text);
        list += `${sum(text)}  ${name(version, id, type)}\n`;
      }
    }
    write('server/SHA256SUMS', list);
    write('server/SHA256SUMS.gpg', [sum(list), ...says, ''].join('\n'));
  };
  const choose = (...ids) => write('var/lib/canaveral-os/runtimes.conf', ids.map(id => `${id}\n`).join(''));
  const run = (version, ...args) => {
    write('usr/lib/os-release', `IMAGE_VERSION=${version}\n`);
    if (!existsSync(join(dir, `efi/EFI/Linux/canaveral_${version}.efi`))) write(`efi/EFI/Linux/canaveral_${version}.efi`);
    return spawnSync(shell, [join(dir, 'usr/lib/canaveral-os/runtimes'), ...args],
      { cwd: dir, encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
  };
  const states = () => Object.fromEntries(JSON.parse(read('run/canaveral-os/runtimes.json')).runtimes.map(({ id, state, reason }) => [id, reason ?? state]));
  // The first half of a start, and what systemd-sysext then makes of it.
  const start = version => {
    for (const path of ['run', 'usr/lib/extension-release.d', 'usr/lib/canaveral-runtimes', 'asked-systemd']) rmSync(join(dir, path), { recursive: true, force: true });
    mkdirSync(join(dir, 'run/extensions'), { recursive: true });
    mkdirSync(join(dir, 'run/canaveral-os'));
    const { status, stderr } = run(version, '--prepare');
    assert.equal(status, 0, stderr);
    const offered = readdirSync(join(dir, 'run/extensions')).map(file => file.slice('canaveral-runtime-'.length, -'.raw'.length));
    for (const id of offered) {
      write(`usr/lib/extension-release.d/extension-release.canaveral-runtime-${id}`);
      write(`usr/lib/canaveral-runtimes/${id}/check`, `#!/bin/sh\n[ ! -e ${dir}/breaks-${id}-${version} ]\n`, 0o755);
    }
    return offered.sort();
  };
  const health = (version, when = 'working') => run(version, '--health', when).status;
  const boot = (version, when) => ({ offered: start(version), result: health(version, when), states: states() });
  const set = (version, link) => { try { return join(store, version, readlinkSync(join(store, version, link))); } catch { return null; } };
  const fetch = version => { const { status, stderr } = run(version); assert.equal(status, 0, stderr); };
  return { dir, store, write, read, publish, choose, run, fetch, start, health, boot, states, set, name, writable };
}
const breaks = (box, id, version) => box.write(`breaks-${id}-${version}`);

test('a chosen runtime starts at the next start, and the last one goes without the server', t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'] });
  box.choose('a');
  box.fetch('1');
  assert.deepEqual(box.states(), { a: 'chosen', b: 'available' });
  assert.deepEqual(box.boot('1'), { offered: ['a'], result: 0, states: { a: 'active', b: 'available' } });
  assert.equal(box.set('1', 'good'), box.set('1', 'next'));
  rmSync(join(box.dir, 'server'), { recursive: true });
  rmSync(join(box.dir, 'var/lib/canaveral-os/runtimes.conf'));
  box.fetch('1');
  assert.deepEqual(box.boot('1'), { offered: [], result: 0, states: { a: 'available', b: 'available' } });
});

test('only a good signature of a key that still counts makes a list count', t => {
  const box = machine(t);
  box.choose('a');
  const valid = good[2];
  for (const says of [[], [good[0], good[1]], [good[0], valid], [good[0], `EXPKEYSIG ${KEY} dev`, valid], [good[0], `REVKEYSIG ${KEY} dev`, valid],
    [good[0], `EXPSIG ${KEY} dev`, valid], [good[0], good[1], good[0], valid], [good[0], 'GOODSIG 0000111122223333 dev', valid],
    [good[0], good[1], `REVKEYSIG ${KEY} dev`, valid], [good[0], good[1], 'VALIDSIG']]) {
    box.publish({ 1: ['a'] }, { says });
    const { status, stderr } = box.run('1');
    assert.equal(status, 1, says.join());
    assert.match(stderr, /Nobody who may publish/);
    assert.equal(box.set('1', 'next'), null);
  }
  // And at the start, for a list that was good when it came.
  box.publish({ 1: ['a'] });
  box.fetch('1');
  box.write(join(box.set('1', 'next').slice(box.dir.length + 1), 'SHA256SUMS.gpg'), [sum(readFileSync(join(box.set('1', 'next'), 'SHA256SUMS'))), good[0], `REVKEYSIG ${KEY} dev`, valid, ''].join('\n'));
  assert.deepEqual(box.start('1'), []);
});

test('a list that changes after its signature was checked is not read again', t => {
  const box = machine(t);
  box.publish({ 1: ['a'] });
  box.choose('a');
  box.fetch('1');
  const set = box.set('1', 'next'), file = box.name('1', 'a', 'raw'), other = 'a 1 x86-64\n\n';
  // Put another file there, with a list that has its checksum, right after the check.
  box.write('after-check', `cd "${set}" && printf '${other.replaceAll('\n', '\\n')}' > other && mv other ${file} && echo "${sum(other)}  ${file}" > SHA256SUMS\n`);
  assert.deepEqual(box.start('1'), []);
  assert.equal(readFileSync(join(set, 'SHA256SUMS'), 'utf8'), `${sum(other)}  ${file}\n`);
});

test('a machine that cannot write leaves a new runtime out and never asks for a restart', { skip: process.getuid() === 0 }, t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'] });
  box.choose('a');
  box.fetch('1');
  box.boot('1');
  box.choose('a', 'b');
  box.fetch('1');
  breaks(box, 'b', '1');
  // It can write at the start, and no longer when b does not work.
  assert.deepEqual(box.start('1'), ['a', 'b']);
  box.writable(false);
  assert.equal(box.health('1'), 0);
  assert.equal(box.states().b, 'Its check failed.');
  for (let time = 0; time < 4; time++) {
    const { offered, result, states } = box.boot('1');
    assert.deepEqual([offered, result, states.a], [['a'], 0, 'active']);
    assert.match(states.b, /cannot write to its disk/);
  }
  box.writable(true);
  assert.deepEqual([box.boot('1').result, box.boot('1').offered], [10, ['a']]);
});

test('a new runtime that stops the machine is left out at the third start', t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'], 2: ['a', 'b'] });
  box.choose('a');
  box.fetch('1');
  box.boot('1');
  box.write('efi/EFI/Linux/canaveral_2+3-0.efi');
  box.choose('a', 'b');
  box.fetch('1');
  for (const version of ['1', '2']) {
    assert.deepEqual([box.start(version), box.start(version)], [['a', 'b'], ['a', 'b']]);
    const { offered, result, states } = box.boot(version, 'trial');
    assert.deepEqual([offered, result, states.a], [['a'], 0, 'active']);
    assert.match(states.b, /set aside/);
  }
});

test('a release on trial only goes for a runtime that worked before', t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'], 2: ['a', 'b'] });
  box.choose('a');
  box.fetch('1');
  box.boot('1');
  // Release 2 waits when somebody chooses b, which works on neither.
  box.write('efi/EFI/Linux/canaveral_2+3-0.efi');
  box.choose('a', 'b');
  box.fetch('1');
  breaks(box, 'b', '2');
  assert.equal(box.boot('2', 'trial').result, 10);
  let next = box.boot('2');
  assert.deepEqual([next.offered, next.result, next.states.a], [['a'], 0, 'active']);
  // Going back to 1, which has a good set and the new choice.
  breaks(box, 'b', '1');
  assert.equal(box.boot('1', 'trial').result, 10);
  next = box.boot('1', 'trial');
  assert.deepEqual([next.offered, next.result], [['a'], 0]);
  // The one that worked does count.
  breaks(box, 'a', '1');
  assert.equal(box.boot('1', 'trial').result, 1);
});

test('what a stopped download left goes before the next one, and what a release still needs stays', t => {
  const box = machine(t);
  box.publish({ 2: ['a'], 3: ['a'] });
  box.choose('a');
  box.fetch('2');
  box.boot('2');
  for (const name of ['0/set.x/file', '1/set.x/file', '2/set.x/file', '3/set.x/file']) box.write(`var/lib/canaveral-os/runtimes/${name}`);
  box.write('efi/EFI/Linux/canaveral_1.efi');
  const { status, stdout } = box.run('2', '--stage', '3');
  assert.equal(status, 0, stdout);
  assert.deepEqual(readdirSync(box.store).sort(), ['1', '2', '3']);
  for (const version of ['2', '3']) {
    assert.equal(readdirSync(join(box.store, version)).filter(name => name.startsWith('set.')).length, 1);
  }
  // Without its boot files, this machine cannot tell which releases it has.
  rmSync(join(box.dir, 'efi'), { recursive: true });
  mkdirSync(join(box.dir, 'efi'));
  const { status: again } = spawnSync(shell, [join(box.dir, 'usr/lib/canaveral-os/runtimes'), '--stage', '3'],
    { cwd: box.dir, env: { PATH: `${join(box.dir, 'bin')}:${process.env.PATH}` } });
  assert.equal(again, 0);
  assert.deepEqual(readdirSync(box.store).sort(), ['1', '2', '3']);
});

test('a runtime that was set aside stays aside on the next release, until somebody chooses again', t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'], 2: ['a', 'b'] });
  box.choose('a', 'b');
  box.fetch('1');
  breaks(box, 'b', '1');
  assert.equal(box.boot('1').result, 10);
  assert.equal(box.run('1', '--stage', '2').status, 0);
  assert.deepEqual(box.boot('2', 'trial').offered, ['a']);
  box.fetch('2');
  assert.deepEqual(box.boot('2').offered, ['a', 'b']);
});

test('a choice that changes during the download counts', t => {
  const box = machine(t);
  box.publish({ 1: ['a', 'b'] });
  box.choose('a');
  box.write('swap', `echo b > ${box.dir}/var/lib/canaveral-os/runtimes.conf\n`);
  box.fetch('1');
  assert.deepEqual(box.boot('1').offered, ['b']);
});
