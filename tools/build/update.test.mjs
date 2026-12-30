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
    .replaceAll('/usr/lib/systemd/', './').replaceAll('/var/lib/', './var/').replaceAll('=/run/', '=./run/').replaceAll('/efi/', './efi/').replaceAll('/dev/canaveral/', './dev/').replace('/proc/cmdline', 'cmdline'));
  write('os/request-restart', readFileSync(source('mkosi.extra/usr/lib/canaveral-os/request-restart'), 'utf8')
    .replaceAll('/var/lib/', './var/').replaceAll('/run/', './run/'), 0o755);
  write('cmdline', 'root=/dev/mapper/root ro\n');
  for (const name of readdirSync(source('mkosi.extra/usr/lib/canaveral-os/transfers'))) {
    write(`os/transfers/${name}`, readFileSync(source(`mkosi.extra/usr/lib/canaveral-os/transfers/${name}`)));
  }
  write('os/update-source', readFileSync(source('mkosi.extra/usr/lib/canaveral-os/update-source')));
  for (const [track, folder] of [['dev', 'dev-3'], ['nightly', 'nightly-3'], ['stable', 'stable-1']]) write(`os/tracks/${track}/folder`, `${folder}\n`);
  // Puts these releases on the disk, each with the tries in the name of its boot file.
  const disk = (...names) => {
    for (const folder of ['efi/EFI/Linux', 'dev']) rmSync(join(dir, folder), { recursive: true, force: true });
    for (const name of names) {
      write(`efi/EFI/Linux/canaveral_${name}.efi`);
      for (const part of ['canaveral', 'canaveral-verity']) write(`dev/${part}_${name.split('+')[0]}`);
    }
  };
  disk('20261227.4');
  write('mount', '#!/bin/sh\necho "$2" > keys\n', 0o755);
  write('uname', '#!/bin/sh\necho x86_64\n', 0o755);
  write('date', '#!/bin/sh\ncase "$*" in *%H) cat hour ;; *%s) echo 1798455600 ;; *) echo 20261228 ;; esac\n', 0o755);
  write('hour', '12\n');
  for (const name of ['flock', 'sync', 'udevadm']) write(name, '#!/bin/sh\n', 0o755);
  // The control interface is not part of this image, so its restart is not there.
  write('systemctl', '#!/bin/sh\n[ "$1" = -q ] && exit 1\necho "$*" > restarts\n', 0o755);
  write('systemd-pull', '#!/bin/sh\necho "$4" > asked\n[ ! -e problem ] || { cat problem >&2; exit 1; }\n[ ! -e early ] || mv early var/canaveral-os/update.conf\ncat list\n', 0o755);
  write('systemd-sysupdate', '#!/bin/sh\necho "$*" > installed\ncp run/canaveral-os/update.json during\n[ ! -e other ] || mv other var/canaveral-os/update.conf\n[ ! -e fails ] || exit 1\n[ ! -e boots ] || touch "efi/EFI/Linux/$(cat boots)"\n', 0o755);
  const settings = lines => write('var/canaveral-os/update.conf', lines.join('\n') + '\n');
  const list = (...names) => write('list', names.map(name => `${'0'.repeat(64)}  ${name}\n`).join(''));
  const update = (...args) => {
    for (const name of ['installed', 'restarts']) rmSync(join(dir, name), { force: true });
    const { status, stderr } = spawnSync('sh', ['update', ...args], { cwd: dir, encoding: 'utf8', env: { PATH: dir + ':' + process.env.PATH } });
    const installed = join(dir, 'installed');
    const report = JSON.parse(readFileSync(join(dir, 'run/canaveral-os/update.json'), 'utf8'));
    assert.equal(report.schema, 1);
    assert.ok(stderr.includes(report.message.replace(/^Refused/, 'refused')), `${stderr} says something else than ${report.message}`);
    return { status, says: stderr, report, restarts: existsSync(join(dir, 'restarts')),
      installs: existsSync(installed) ? readFileSync(installed, 'utf8').split(' ').at(-1).trim() : null };
  };
  const refuses = (pattern, state = 'failed', ...args) => {
    const result = update(...args);
    assert.equal(result.status, state === 'failed' ? 1 : 0, result.says);
    assert.match(result.says, pattern);
    assert.deepEqual([result.installs, result.restarts, result.report.state], [null, false, state]);
    return result.report;
  };
  const boots = () => readdirSync(join(dir, 'efi/EFI/Linux')).sort().map(name => name.slice('canaveral_'.length, -'.efi'.length));
  return { dir, write, disk, settings, list, update, refuses, boots, read: name => readFileSync(join(dir, name), 'utf8') };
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
  assert.deepEqual([result.status, result.installs, result.restarts], [0, '20261227.10', true], result.says);
  // Until it restarts, nobody can ask for a shutdown that would come too late.
  assert.equal(read('run/canaveral-os/restart'), 'update\n');
  assert.deepEqual(result.report, { schema: 1, state: 'restart-needed', message: 'Release 20261227.10 is installed and starts at the next restart.',
    onTrial: false, track: 'dev', install: 'at-once', pendingVersion: '20261227.10', checkedAt: 1798455600 });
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
  settings(['track=dev', 'restart=no']);
  assert.deepEqual([update().installs, update().restarts], ['20261227.10', false]);
  write('fails');
  const failed = update();
  assert.deepEqual([failed.status, failed.report.state, failed.restarts], [1, 'failed', false]);
  assert.match(failed.says, /Release 20261227\.10 could not be installed/);
});

test('a system that runs from memory only gets its boot file', t => {
  const { dir, write, disk, settings, list, update, refuses, boots, read } = machine(t);
  settings(['track=dev']);
  list('canaveral-dev_20261228.1.memory-x86-64.efi', 'canaveral-dev_20261229.1.boot-x86-64.efi', future);
  write('var/canaveral-os/driver-packs/canaveral-network_20261227.4.raw');
  write('cmdline', 'ro canaveral.memory=1 canaveral.state=disk quiet\n');
  const result = update();
  assert.deepEqual([result.status, result.installs, result.restarts], [0, '20261228.1', true], result.says);
  assert.deepEqual(readdirSync(join(dir, 'run/canaveral-os/update/definitions')), ['20-boot.transfer']);
  const text = read('run/canaveral-os/update/definitions/20-boot.transfer');
  assert.match(text, /^MatchPattern=canaveral-dev_@v\.memory-%a\.efi$/m);
  assert.doesNotMatch(text, /[{}]/);
  // It has no system partitions, so its boot file is enough to go back to.
  disk('20261227.4', '20261226.1');
  rmSync(join(dir, 'dev'), { recursive: true });
  assert.equal(update('--status').report.previousVersion, '20261226.1');
  assert.equal(update('--go-back').restarts, true);
  assert.deepEqual(boots(), ['20261226.1+3-0', '20261227.4+0-10']);
});

test('a machine that keeps nothing installs nothing', t => {
  const { write, disk, settings, list, refuses } = machine(t);
  disk();
  settings(['track=dev']);
  list('canaveral-dev_20261228.1.memory-x86-64.efi', future);
  write('cmdline', 'ro canaveral.memory=1 canaveral.state=none\n');
  for (const action of [[], ['--status']]) assert.equal(refuses(/This machine keeps nothing/, 'idle', ...action).onTrial, false);
  for (const action of ['--now', '--go-back']) refuses(/This machine keeps nothing/, 'failed', action);
});

test('a machine asks the releases of this project unless it knows another server', t => {
  const { settings, list, update, read } = machine(t);
  settings(['track=stable']);
  list('canaveral-stable_20261227.4.boot-x86-64.efi', future);
  assert.equal(update().report.message, 'Release 20261227.4 is the newest.');
  assert.equal(read('asked'), 'https://github.com/canaveralorg/canaveral-os/releases/download/stable-1/SHA256SUMS\n');
});

test('a machine refuses lists that do not count for it', t => {
  const { settings, list, write, refuses } = machine(t);
  const newer = 'canaveral-dev_20261228.1.boot-x86-64.efi';
  assert.equal(refuses(/follows no track/, 'idle').track, undefined);
  settings(['track=beta"']);
  refuses(/refused: there is no track with that name/);
  settings(['track=dev', 'install=whenever']);
  refuses(/refused: the setting for the moment of an update is not known/);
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
  refuses(/The newest release of the dev track is 20261226\.9, older than 20261227\.4/, 'waiting');
  refuses(/older than/, 'waiting', '--now');
  list(newer, future);
  write('problem', 'Signature verification failed.\n');
  refuses(/refused: nobody who may publish for the dev track signed the update list/);
  write('problem', 'HTTP request to http://x/SHA256SUMS.gpg failed with code 404.\n');
  refuses(/refused: the update list is not signed/);
  write('problem', 'Could not resolve host\n');
  refuses(/The update server https:\/\/github\.com\/\S+ did not answer\. This machine keeps running release 20261227\.4/);
});

test('a machine keeps the release to go back to until its own has passed the check', t => {
  const { dir, settings, list, write, refuses, update } = machine(t);
  settings(['track=dev']);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  rmSync(join(dir, 'efi/EFI/Linux/canaveral_20261227.4.efi'));
  write('efi/EFI/Linux/canaveral_20261227.4+2-1.efi');
  assert.equal(refuses(/Release 20261227\.4 first has to pass its own check/, 'waiting').onTrial, true);
  refuses(/first has to pass/, 'waiting', '--now');
  write('efi/EFI/Linux/canaveral_20261227.4.efi');
  assert.equal(update().installs, '20261228.1');
});

test('each track has its own moment for an update, and the user can choose another', t => {
  const { settings, list, write, refuses, update } = machine(t);
  const all = ['dev', 'nightly', 'stable'].map(track => `canaveral-${track}_20261228.1.boot-x86-64.efi`);
  list(...all, future);
  settings(['track=stable']);
  assert.equal(refuses(/Release 20261228\.1 is available and waits for approval/, 'waiting').pendingVersion, '20261228.1');
  assert.deepEqual([update('--now').installs, update('--now').restarts], ['20261228.1', true]);
  settings(['track=stable', 'install=at-once']);
  assert.equal(update().installs, '20261228.1');
  settings(['track=nightly']);
  for (const [hour, night, open] of [['12', '', false], ['01', '', false], ['02', '', true], ['04', '', true], ['05', '', false],
    ['23', '22-04', true], ['03', '22-04', true], ['04', '22-04', false], ['09', '08-10', true], ['03', 'late', true]]) {
    write('hour', hour + '\n');
    settings(['track=nightly', night && `night=${night}`]);
    if (open) assert.equal(update().installs, '20261228.1', hour);
    else refuses(/is available and is installed between \d\d:00 and \d\d:00 UTC/, 'waiting');
  }
  // An installed release that waits for its restart is not offered again.
  write('efi/EFI/Linux/canaveral_20261228.1+3-0.efi');
  settings(['track=stable']);
  refuses(/Release 20261228\.1 is installed and starts at the next restart/, 'restart-needed');
  refuses(/Release 20261228\.1 is installed and starts at the next restart/, 'restart-needed', '--status');
});

test('a release that failed here is skipped, also after its files are gone', t => {
  const { dir, settings, list, write, refuses, update } = machine(t);
  const release = version => `canaveral-dev_${version}.boot-x86-64.efi`;
  settings(['track=dev']);
  list(release('20261227.4'), release('20261228.1'), future);
  write('efi/EFI/Linux/canaveral_20261228.1+0-3.efi');
  const report = refuses(/Release 20261228\.1 did not work on this machine, so release 20261227\.4 runs again/, 'idle', '--status');
  assert.deepEqual([report.previousVersion, report.pendingVersion], [undefined, undefined]);
  refuses(/Release 20261228\.1 is skipped, because it failed/, 'idle');
  refuses(/is skipped, because it failed/, 'idle', '--now');
  // The next good one replaces it, also when that is older than the bad one.
  list(release('20261227.9'), release('20261228.1'), future);
  assert.equal(update().installs, '20261227.9');
  list(release('20261228.1'), release('20261228.10'), future);
  assert.equal(update().installs, '20261228.10');
  rmSync(join(dir, 'efi/EFI/Linux/canaveral_20261228.1+0-3.efi'));
  list(release('20261228.1'), future);
  refuses(/is skipped, because it failed/, 'idle');
});

test('the user can go back to the previous release, and the machine stays there', t => {
  const { dir, write, disk, settings, list, refuses, update, boots, read } = machine(t);
  settings(['track=dev']);
  list('canaveral-dev_20261227.4.boot-x86-64.efi', future);
  assert.deepEqual(update('--go-back').report.message, 'There is no previous release on this machine.');
  disk('20261226.1', '20261227.4');
  assert.equal(refuses(/is the newest/, 'idle').previousVersion, '20261226.1');
  // Its files can be damaged by now, so it gets tries like a new one.
  write('var/canaveral-os/memory-packs', 'network\nstorage\n');
  const back = update('--go-back');
  assert.equal(existsSync(join(dir, 'var/canaveral-os/memory-packs')), false);
  assert.deepEqual([back.restarts, back.report.state, back.report.message], [true, 'restart-needed', 'Going back to release 20261226.1.']);
  assert.deepEqual(boots(), ['20261226.1+3-0', '20261227.4+0-10']);
  assert.equal(read('var/canaveral-os/skipped'), '20261227.4\n');
  // An update that was cut off has emptied its place on the disk.
  for (const part of ['canaveral', 'canaveral-verity']) {
    disk('20261226.1', '20261227.4');
    rmSync(join(dir, `dev/${part}_20261226.1`));
    assert.equal(refuses(/is the newest/, 'idle').previousVersion, undefined);
    assert.equal(refuses(/There is no previous release/, 'failed', '--go-back').previousVersion, undefined);
    assert.deepEqual(boots(), ['20261226.1', '20261227.4']);
  }
});

test('a machine that waits for its restart into another release keeps saying so', t => {
  const { disk, settings, list, refuses, update, boots } = machine(t);
  const waits = version => {
    for (const args of [[], ['--status'], ['--now']]) {
      assert.equal(refuses(new RegExp(`Release ${version} is installed and starts at the next restart`), 'restart-needed', ...args).pendingVersion, version);
    }
  };
  list('canaveral-dev_20261227.4.boot-x86-64.efi', 'canaveral-stable_20261226.1.boot-x86-64.efi', future);
  disk('20261226.1', '20261227.4');
  settings(['track=dev', 'restart=no']);
  assert.deepEqual([update('--go-back').restarts, boots()], [false, ['20261226.1+3-0', '20261227.4+0-10']]);
  waits('20261226.1');
  // Asked again, now that the machine may restart.
  settings(['track=dev']);
  assert.equal(update('--go-back').restarts, true);
  // Back to a newer one. That one goes first, so this one can keep its name.
  disk('20261227.4', '20261228.1+0-10');
  settings(['track=dev', 'restart=no']);
  assert.deepEqual([update('--go-back').restarts, boots()], [false, ['20261227.4', '20261228.1+3-0']]);
  waits('20261228.1');
  refuses(/There is no other release to go back to/, 'restart-needed', '--go-back');
  disk('20261227.4');
  settings(['track=stable', 'install=at-once', 'older=yes', 'restart=no']);
  assert.equal(update().installs, '20261226.1');
  disk('20261226.1+3-0', '20261227.4+0-10');
  waits('20261226.1');
});

test('settings that change during an update count before the restart', t => {
  const { disk, write, settings, list, update, boots, read } = machine(t);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  const change = (...lines) => {
    disk('20261227.4');
    settings(['track=dev']);
    write('other', lines.join('\n') + '\n');
    write('boots', 'canaveral_20261228.1+3-0.efi');
    const { installs, restarts, report } = update();
    assert.equal(installs, '20261228.1');
    return [restarts, report.state, boots()];
  };
  assert.deepEqual(change('track=dev', 'install=approval'), [false, 'waiting', ['20261227.4']]);
  assert.deepEqual(change('restart=no'), [false, 'idle', ['20261227.4']]);
  // The new choice allows it too.
  assert.deepEqual(change('track=dev', 'install=at-once'), [true, 'restart-needed', ['20261227.4', '20261228.1+3-0']]);
  // A release that was approved and installed before is not taken away.
  disk('20261227.4', '20261228.1+3-0');
  settings(['track=dev', 'restart=no']);
  write('other', 'track=dev\ninstall=approval\n');
  assert.deepEqual([update().report.state, boots()], ['restart-needed', ['20261227.4', '20261228.1+3-0']]);
  assert.match(read('var/canaveral-os/update.conf'), /approval/);
});

test('settings that change before an approved release starts count too', t => {
  const { disk, write, settings, list, update, boots } = machine(t);
  // The server has no newer release, but one was installed here before.
  list('canaveral-stable_20261227.4.boot-x86-64.efi', future);
  disk('20261227.4', '20261228.1+3-0');
  settings(['track=stable']);
  assert.equal(update('--now').restarts, true);
  write('early', 'install=approval\n');
  const { restarts, report } = update('--now');
  assert.deepEqual([restarts, report.state, report.pendingVersion], [false, 'idle', '20261228.1']);
  assert.deepEqual(boots(), ['20261227.4', '20261228.1+3-0']);
});

test('a release that makes room for an update is no release to go back to', t => {
  const { disk, write, settings, list, update, read } = machine(t);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  settings(['track=dev']);
  disk('20261226.1', '20261227.4');
  write('fails');
  const { report } = update();
  assert.equal(JSON.parse(read('during')).previousVersion, undefined);
  // Nothing was replaced yet when it failed.
  assert.deepEqual([report.state, report.previousVersion, report.pendingVersion], ['failed', '20261226.1', undefined]);
});

test('the choice for an older release is gone when the track is not behind', t => {
  const { settings, list, update, read } = machine(t);
  settings(['track=stable', 'older=yes', 'restart=no']);
  list('canaveral-stable_20261227.4.boot-x86-64.efi', future);
  assert.equal(update().report.message, 'Release 20261227.4 is the newest.');
  assert.equal(read('var/canaveral-os/update.conf'), 'track=stable\nrestart=no\n');
});

test('a release that has to run again is not on trial again', t => {
  const { disk, settings, list, refuses, boots } = machine(t);
  settings(['track=dev']);
  list('canaveral-dev_20261227.4.boot-x86-64.efi', future);
  // The names that the boot loader leaves after three starts of the other one.
  disk('20261226.1+0-3', '20261227.4+0-11');
  const report = refuses(/Release 20261226\.1 did not work on this machine, so release 20261227\.4 runs again/, 'idle', '--status');
  assert.deepEqual([report.onTrial, report.previousVersion, boots()], [false, undefined, ['20261226.1+0-3', '20261227.4']]);
  // The power failed before this release had made room for the older one.
  disk('20261226.1+3-0', '20261227.4');
  assert.deepEqual([refuses(/is the newest/, 'idle').previousVersion, boots()], ['20261226.1', ['20261226.1+3-0', '20261227.4']]);
  // The last try of a new release is still a try.
  disk('20261226.1', '20261227.4+0-3');
  assert.equal(refuses(/is being tried/, 'idle', '--status').onTrial, true);
});

test('nothing unchecked gets into the status file', t => {
  const { disk, write, settings, update, boots } = machine(t);
  disk('20261226.1', '20261227.4');
  write('efi/EFI/Linux/canaveral_x"y.efi');
  settings(['track=dev"', 'install="night"']);
  // update() reads the status file as JSON each time.
  assert.equal(update().report.message, 'Refused: there is no track with that name.');
  settings(['track=dev', 'install="night"']);
  for (const args of [[], ['--status'], ['--now']]) {
    const { report } = update(...args);
    assert.deepEqual([report.message, report.install], ['Refused: the setting for the moment of an update is not known.', 'approval']);
  }
  assert.equal(update('--go-back').report.state, 'restart-needed');
  assert.deepEqual(boots(), ['20261226.1+3-0', '20261227.4+0-10', 'x"y']);
});

test('a machine takes an older release only when the user asks for it', t => {
  const { dir, write, disk, settings, list, refuses, update, boots, read } = machine(t);
  const keepsPacks = () => existsSync(join(dir, 'var/canaveral-os/memory-packs'));
  list('canaveral-stable_20261226.1.boot-x86-64.efi', future);
  settings(['track=stable', 'install=at-once']);
  refuses(/The newest release of the stable track is 20261226\.1, older than 20261227\.4\. This machine waits for a newer one/, 'waiting');
  settings(['track=stable', 'install=at-once', 'older=yes']);
  write('var/canaveral-os/memory-packs', 'network\n');
  const result = update();
  assert.deepEqual([result.installs, result.restarts, keepsPacks()], ['20261226.1', true, true]);
  // The boot loader prefers the newest release that has tries left.
  assert.deepEqual(boots(), ['20261227.4+0-10']);
  assert.equal(read('var/canaveral-os/update.conf'), 'track=stable\ninstall=at-once\n');
  // The installer leaves alone what is on the disk already. It gets new tries, also after it failed.
  for (const name of ['20261226.1', '20261226.1+0-3', '20261226.1+0-10']) {
    disk(name, '20261227.4');
    settings(['track=stable', 'install=at-once', 'older=yes']);
    write('var/canaveral-os/memory-packs', 'network\n');
    assert.deepEqual([update().restarts, boots()], [true, ['20261226.1+3-0', '20261227.4+0-10']], name);
    // One that worked here can have fewer driver packs.
    assert.equal(keepsPacks(), name.endsWith('+0-3'), name);
  }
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

test('disk updates stage chosen runtimes before asking sysupdate to install a boot file', t => {
  const { write, settings, list, update, read } = machine(t);
  settings(['track=dev', 'restart=no']);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  write('var/canaveral-os/runtimes.conf', 'marker\n');
  write('os/runtimes', '#!/bin/sh\necho "$*" > runtime-stage\n[ -e runtime-ready ] || { echo "Release 20261228.1 has no runtime marker."; exit 1; }\n', 0o755);
  let result = update();
  assert.equal(result.installs, null);
  assert.match(result.says, /is not installed. Release 20261228.1 has no runtime marker. This machine keeps/);
  assert.equal(read('runtime-stage'), '--stage 20261228.1\n');

  write('runtime-ready');
  write('systemd-sysupdate', '#!/bin/sh\n[ -f runtime-stage ] || exit 1\necho "$*" > installed\n', 0o755);
  result = update();
  assert.equal(result.installs, '20261228.1');
  assert.equal(result.restarts, false);
});

test('a machine that had runtimes stages them for an update, also when nothing is chosen any more', t => {
  const { settings, write, list, update, read } = machine(t);
  settings(['track=dev', 'restart=no']);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  write('os/runtimes', '#!/bin/sh\necho "$*" >> runtime-stage\n', 0o755);
  write('var/canaveral-os/runtimes/20261227.4/file');
  assert.equal(update().installs, '20261228.1');
  assert.match(read('runtime-stage'), /^--stage 20261228\.1\n/);
});

test('a release that waits for the restart is not called missing when it lacks a new choice', t => {
  const { settings, write, list, disk, update } = machine(t);
  settings(['track=dev', 'restart=no']);
  list('canaveral-dev_20261228.1.boot-x86-64.efi', future);
  disk('20261227.4', '20261228.1+3-0');
  write('var/canaveral-os/runtimes.conf', 'marker\n');
  write('os/runtimes', '#!/bin/sh\n[ "$1" = --prune ] || { echo "Release 20261228.1 has no runtime marker."; exit 1; }\n', 0o755);
  const { report, says } = update();
  assert.equal(report.state, 'restart-needed', says);
  assert.match(report.message, /is installed and starts at the next restart\. Release 20261228\.1 has no runtime marker\./);
});

test('going back does not wait for a runtime that is being fetched', t => {
  const { settings, write, disk, update } = machine(t);
  settings(['track=dev', 'restart=no']);
  disk('20261227.4', '20261226.1');
  write('busy');
  write('flock', '#!/bin/sh\n[ "$1" != -n ] || [ ! -e busy ]\n', 0o755);
  write('systemctl', '#!/bin/sh\ncase "$*" in "stop "*canaveral-os-runtimes.service*) rm busy ;; esac\n', 0o755);
  const { report, says } = update('--go-back');
  assert.match(report.message, /Going back to release 20261226\.1/, says);
});
