import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coreFiles, earlyFiles, labPrograms, packFiles, unexpectedEarlyPaths } from './debian-os/core-files.mjs';
import { driverGroup, planDrivers } from './debian-os/drivers.mjs';
import { readElf } from './debian-os/elf.mjs';
import { selectFirmware } from './debian-os/firmware.mjs';
import { rootEntries } from './debian-os/inventory.mjs';
import { filesIn, logins } from './debian-os/logins.mjs';

const libraries = '/usr/lib/aarch64-linux-gnu';
const units = '/usr/lib/systemd/system';

function tree(t) {
  const root = mkdtempSync(join(tmpdir(), 'core-image-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = path => mkdirSync(dirname(join(root, path)), { recursive: true });
  return {
    root,
    write(path, data = '', mode = 0o644) { parent(path); writeFileSync(join(root, path), data, { mode }); },
    link(path, target) { parent(path); symlinkSync(target, join(root, path)); },
    entries: () => rootEntries(root),
  };
}

// A minimal ELF file: one segment that maps the file, the dynamic table and,
// if asked for, the note with libraries that the program loads itself.
function elf(needed = [], optional) {
  const names = Buffer.from(`\0${needed.map(name => `${name}\0`).join('')}`);
  const json = Buffer.from(`${JSON.stringify(optional ?? [])}\0`);
  const note = Buffer.concat([Buffer.alloc(12), Buffer.from('FDO\0'), json, Buffer.alloc(-json.length & 3)]);
  [4, json.length, 0x407c0c0a].forEach((value, index) => note.writeUInt32LE(value, index * 4));
  const table = Buffer.alloc((needed.length + 2) * 16);
  const start = 64 + 3 * 56;
  let offset = 1;
  needed.forEach((name, index) => {
    table.writeBigInt64LE(1n, index * 16);
    table.writeBigUInt64LE(BigInt(offset), index * 16 + 8);
    offset += name.length + 1;
  });
  table.writeBigInt64LE(5n, needed.length * 16);
  table.writeBigUInt64LE(BigInt(0x10000 + start + table.length), needed.length * 16 + 8);
  const header = Buffer.alloc(start);
  header.write('\x7fELF\x02\x01\x01', 'latin1');
  header.writeBigUInt64LE(64n, 32);
  header.writeUInt16LE(56, 54);
  header.writeUInt16LE(3, 56);
  const bytes = start + table.length + names.length + note.length;
  [[1, 0, bytes], [2, start, table.length], [4, start + table.length + names.length, optional ? note.length : 0]]
    .forEach(([type, at, length], index) => {
      header.writeUInt32LE(type, 64 + index * 56);
      header.writeBigUInt64LE(BigInt(at), 72 + index * 56);
      header.writeBigUInt64LE(BigInt(0x10000 + at), 80 + index * 56);
      header.writeBigUInt64LE(BigInt(length), 96 + index * 56);
    });
  return Buffer.concat([header, table, names, note]);
}

test('reads the libraries that a program needs and those it loads itself', t => {
  const { root, write } = tree(t);
  write('/program', elf(['libc.so.6', 'libx.so.1'], [{ soname: ['libkmod.so.2'], priority: 'recommended' }]));
  assert.deepEqual(readElf(join(root, 'program')), { needed: ['libc.so.6', 'libx.so.1'],
    optional: [{ soname: ['libkmod.so.2'], priority: 'recommended' }], interpreter: undefined });
  write('/text', 'not a program, but long enough to hold the whole header of one, which is 64 bytes');
  assert.throws(() => readElf(join(root, 'text')), /Expected a 64-bit/);
});

test('keeps listed programs with their libraries and nothing else', t => {
  const { root, write, link, entries } = tree(t);
  write('/usr/lib/systemd/systemd', elf(['libsystemd-core.so'], [
    { soname: ['libkmod.so.2'], priority: 'recommended' }, { soname: ['libarchive.so.13'], priority: 'suggested' }]), 0o755);
  write(`${libraries}/systemd/libsystemd-core.so`, elf(['libz.so.1']));
  link(`${libraries}/libz.so.1`, 'libz.so.1.3');
  for (const name of ['libz.so.1.3', 'libkmod.so.2', 'libarchive.so.13', 'libunused.so.1']) write(`${libraries}/${name}`, elf());
  write('/usr/bin/perl', elf(), 0o755);
  write('/usr/sbin/runc', elf(), 0o755);
  write('/usr/share/doc/libz/copyright', 'license');
  write('/usr/share/doc/libz/changelog.gz', 'history');
  const kept = coreFiles(root, entries());
  assert.deepEqual([...kept.keys()].sort(), [`${libraries}/libkmod.so.2`, `${libraries}/libz.so.1`, `${libraries}/libz.so.1.3`,
    `${libraries}/systemd/libsystemd-core.so`, '/usr/lib/systemd/systemd', '/usr/share/doc/libz/copyright']);
  assert.ok([...kept.values()].every(({ need, reason }) => need && reason));
  // What is left is stable, so the finished image passes the same rules.
  for (const { path, type } of entries()) if (type !== 'directory' && !kept.has(path)) rmSync(join(root, path));
  assert.deepEqual([...coreFiles(root, entries()).keys()].sort(), [...kept.keys()].sort());
});

test('the pack for Wi-Fi gets its program, and only libraries that the core image lacks', t => {
  const { root, write, link, entries } = tree(t);
  write('/usr/bin/systemctl', elf(['libc.so.6']), 0o755);
  write('/usr/sbin/wpa_supplicant', elf(['libc.so.6', 'libnl-3.so.200']), 0o755);
  write('/usr/sbin/wpa_cli', elf(['libreadline.so.8']), 0o755);
  link(`${libraries}/libnl-3.so.200`, 'libnl-3.so.200.26.0');
  for (const name of ['libc.so.6', 'libnl-3.so.200.26.0', 'libreadline.so.8']) write(`${libraries}/${name}`, elf());
  assert.deepEqual([...packFiles(root, entries(), 'wifi')].sort(), [
    [`${libraries}/libnl-3.so.200`, '/usr/lib/canaveral-wifi/lib/libnl-3.so.200'],
    [`${libraries}/libnl-3.so.200.26.0`, '/usr/lib/canaveral-wifi/lib/libnl-3.so.200.26.0'],
    ['/usr/sbin/wpa_supplicant', '/usr/lib/canaveral-wifi/wpa_supplicant'],
  ]);
  assert.equal(packFiles(root, entries(), 'network').size, 0);
  assert.throws(() => packFiles(root, entries(), 'setup'), /The system has no mke2fs for the pack setup/);
  // One that the core image has too still gets its own name in the pack.
  for (const name of ['mke2fs', 'mkfs.fat']) write(`/usr/sbin/${name}`, elf(['libc.so.6']), 0o755);
  write('/usr/bin/systemd-cryptenroll', elf(['libc.so.6']), 0o755);
  assert.deepEqual([...packFiles(root, entries(), 'setup').values()].sort(),
    ['mkfs.ext4', 'mkfs.vfat', 'systemd-cryptenroll'].map(name => `/usr/lib/canaveral-setup/${name}`));
  assert.ok(![...coreFiles(root, entries()).keys()].some(path => /wpa|libnl/.test(path)));
});

test('refuses a program without its library or interpreter', t => {
  const { root, write, entries } = tree(t);
  write('/usr/bin/systemctl', elf(['libgone.so.1']), 0o755);
  write('/usr/lib/canaveral-os/health', '#!/bin/sh\n', 0o755);
  assert.throws(() => coreFiles(root, entries()), error =>
    /systemctl needs libgone\.so\.1/.test(error.message) && /health needs \/bin\/sh/.test(error.message));
});

test('drops services without their program, with their links, sockets and settings', t => {
  const { root, write, link, entries } = tree(t);
  write('/usr/bin/systemctl', elf(), 0o755);
  write(`${units}/kept.service`, '[Service]\nExecStart=-/bin/systemctl poweroff\n');
  write(`${units}/bare-name.service`, '[Service]\nExecStart=systemctl poweroff\n');
  write(`${units}/kept.socket`, '[Socket]\n');
  write(`${units}/gone.service`, '[Service]\nExecStart=/usr/lib/systemd/systemd-gone\n');
  write(`${units}/gone.socket`, '[Socket]\n');
  write(`${units}/gone.service.d/limits.conf`, '[Service]\n');
  write(`${units}/other.socket`, '[Socket]\nService=gone.service\n');
  link(`${units}/sockets.target.wants/gone.socket`, '../gone.socket');
  link(`${units}/alias.service`, 'gone.service');
  link('/etc/systemd/system/multi-user.target.wants/kept.service', `${units}/kept.service`);
  link('/etc/systemd/system/multi-user.target.wants/alias.service', `${units}/alias.service`);
  // The keys Ctrl-Alt-Delete would start this one.
  link(`${units}/ctrl-alt-del.target`, 'reboot.target');
  assert.deepEqual([...coreFiles(root, entries()).keys()].filter(path => path.includes('/system/')).sort(), [
    '/etc/systemd/system/multi-user.target.wants/kept.service', `${units}/bare-name.service`, `${units}/kept.service`, `${units}/kept.socket`]);
});

test('only an image for the lab has a root console', t => {
  const { root, write, entries } = tree(t);
  for (const name of ['bash', 'dash', 'wc']) write(`/usr/bin/${name}`, elf(), 0o755);
  write('/usr/lib/systemd/system-generators/systemd-getty-generator', elf(), 0o755);
  write(`${units}/serial-getty@.service`, '[Service]\nExecStart=-/sbin/agetty\n');
  write(`${units}/serial-getty@ttyS0.service.d/lab-shell.conf`, '[Service]\nExecStart=\nExecStart=-/bin/bash\n');
  assert.deepEqual([...coreFiles(root, entries()).keys()], ['/usr/bin/dash']);
  assert.deepEqual([...coreFiles(root, entries(), { lab: true }).keys()].sort(), entries().filter(({ type }) => type !== 'directory').map(({ path }) => path).sort());
  assert.deepEqual(logins(entries(), filesIn(root), 'root=/dev/mapper/root ro systemd.import_credentials=no').sort(), ['Gives a shell or a login: /usr/bin/bash',
    'Gives a shell or a login: /usr/lib/systemd/system-generators/systemd-getty-generator',
    `Starts a shell or a login: ${units}/serial-getty@.service`, `Starts a shell or a login: ${units}/serial-getty@ttyS0.service.d/lab-shell.conf`]);
});

test('the scripts of the system use no program that only the lab has', () => {
  const extra = fileURLToPath(new URL('../../mkosi.extra', import.meta.url));
  const used = new RegExp(`(?:^|[|;&(\`{!]|\\b(?:if|then|do|else|while|until|exec|xargs))\\s*(?:${labPrograms.join('|')})(?=\\s|$)`, 'm');
  let scripts = 0;
  for (const { path, type, executable } of rootEntries(extra)) {
    if (type !== 'file' || !executable) continue;
    const text = readFileSync(join(extra, path), 'utf8');
    if (!text.startsWith('#!')) continue;
    scripts += 1;
    assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), used, path);
  }
  assert.ok(scripts > 5);
  assert.match('a | wc -l', used);
});

test('finds every way to log in', t => {
  const { root, write, link, entries } = tree(t);
  const settings = 'root=/dev/mapper/root ro console=ttyS0 panic=10 systemd.import_credentials=no systemd.verity_root_data=/dev/x';
  write('/usr/bin/dash', elf(), 0o755);
  write('/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\n');
  write('/etc/shadow', 'root:*:20000:0:99999:7:::\ncanaveral-core:!*:20000::::::\n');
  write('/etc/gshadow', 'root:*::\nsystemd-journal:!*::\nstaff:::\n');
  // The units of the image itself, which have to pass.
  for (const folder of ['mkosi.extra', 'mkosi.profiles/daemon/mkosi.extra']) {
    const own = new URL(`../../${folder}/usr/lib/systemd/system/`, import.meta.url);
    for (const name of readdirSync(own).filter(name => name.endsWith('.service'))) write(`${units}/${name}`, readFileSync(new URL(name, own)));
  }
  write(`${units}/quiet.service`, '[Service]\nStandardInput=null\n');
  write('/usr/share/doc/login/copyright', 'text');
  assert.deepEqual(logins(entries(), filesIn(root), settings), []);

  const added = {
    '/usr/sbin/sshd': 'Gives a shell', '/usr/sbin/agetty': 'Gives a shell', '/usr/bin/su': 'Gives a shell', '/usr/bin/sudo': 'Gives a shell',
    '/usr/lib/canaveral-setup/bash': 'Gives a shell', '/usr/lib/systemd/systemd-sulogin-shell': 'Gives a shell', '/usr/lib/systemd/system-generators/systemd-debug-generator': 'Gives a shell',
    '/root/.ssh/authorized_keys': 'Lets somebody log in', '/etc/pam.d/login': 'Lets somebody log in',
    [`${units}/debug-shell.service`]: 'Starts a shell', '/etc/systemd/system/getty.target.wants/getty@tty1.service': 'Starts a shell',
  };
  for (const [path, why] of Object.entries(added)) {
    write(path, '', why === 'Gives a shell' ? 0o755 : 0o644);
    assert.deepEqual(logins(entries(), filesIn(root), settings).map(line => line.replace(/ or a login/, '')), [`${why}: ${path}`]);
    rmSync(join(root, path));
  }
  link('/usr/bin/bash', 'dash');
  assert.match(logins(entries(), filesIn(root), settings).join(), /\/usr\/bin\/bash/);
  rmSync(join(root, '/usr/bin/bash'));
  for (const input of ['StandardInput=tty', 'StandardInput = tty-force', '  StandardInput=\\\n  tty', '# what it reads \\\nStandardInput=tty', 'StandardInput=\\\n; not this\n  tty',
    'ExecStartPre=sh -c "exec sh </dev/console"', 'ExecStart=sh -c "exec sh <>/dev/ttyS0"', `ExecStart=sh -c "exec sh < '/dev/tty1'"`, 'StandardInput=socket', 'StandardInput=file:/dev/tty1', 'StandardInput=file:/run/../dev/tty1', 'TTYPath=/dev/tty2']) {
    write(`${units}/new.service`, `[Service]\nExecStart=/bin/sh\n${input}\n`);
    assert.deepEqual(logins(entries(), filesIn(root), settings), [`Reads from a keyboard: ${units}/new.service`]);
  }
  rmSync(join(root, units, 'new.service'));
  for (const [unit, program] of [
    ['canaveral-screen.service', '/bin/sh'],
    ['canaveral-connection@.service', '/usr/lib/canaveral-os/canaveral-connection-x'],
    // systemd starts what comes after a semicolon as well.
    ['canaveral-screen.service', '/usr/lib/canaveral-os/canaveral-connection screen ; /bin/sh'],
    ['canaveral-network@.service', '/bin/sh'],
    ['canaveral-os-control@.service', '/usr/lib/canaveral-core/canaverald run'],
    ['canaveral-os-direct.service', '/usr/lib/canaveral-core/canaverald --machine-direct run'],
  ]) {
    write(`${units}/${unit}.d/new.conf`, `[Service]\nExecStart=\nExecStart=${program}\n`);
    assert.deepEqual(logins(entries(), filesIn(root), settings), [`Starts another program than its own: ${units}/${unit}.d/new.conf`]);
    rmSync(join(root, units, `${unit}.d/new.conf`));
  }
  for (const unit of ['canaveral-.service', 'service']) {
    write(`${units}/${unit}.d/new.conf`, '[Service]\nExecStart =\nExecStart = /bin/sh\n');
    assert.deepEqual(logins(entries(), filesIn(root), settings), [`Starts a program in many services: ${units}/${unit}.d/new.conf`]);
    rmSync(join(root, units, `${unit}.d/new.conf`));
  }
  for (const [value, bad] of [['no', false], ['yes', true]]) {
    write('/usr/lib/systemd/system.conf.d/new.conf', `[Manager]\nCrashAction=reboot\nCrashShell=${value}\n`);
    assert.deepEqual(logins(entries(), filesIn(root), settings), bad ? ['Gives a shell after a crash: /usr/lib/systemd/system.conf.d/new.conf'] : []);
  }
  rmSync(join(root, '/usr/lib/systemd/system.conf.d/new.conf'));
  for (const password of ['', '$y$j9T$abc']) {
    write('/etc/shadow', `root:${password}:20000:0:99999:7:::\n`);
    assert.deepEqual(logins(entries(), filesIn(root), settings), ['Has a password, or needs none: root in /etc/shadow']);
  }
  write('/etc/shadow', 'root:!:20000::::::\n');
  for (const option of ['init=/bin/sh', 'rdinit=/bin/sh', 'systemd.debug_shell', 'systemd.crash_shell', 'systemd.unit=rescue.target', 'rescue', '1', '-b', 'rd.break',
    'systemd.run=/bin/x', 'systemd.import_credentials=yes', 'systemd.import-credentials', 'rd.systemd.debug-shell=1', '"systemd.debug-shell"', 'kgdboc=ttyS0']) {
    const shown = option.replaceAll('"', '').replace(/^[^=]+/, name => name.replaceAll('-', '_'));
    assert.deepEqual(logins(entries(), filesIn(root), `${settings} ${option}`), [`Starts something else than the system: kernel option ${shown}`]);
  }
  const without = settings.replace('systemd.import_credentials=no', '');
  assert.match(logins(entries(), filesIn(root), without).join(), /^Takes settings from the boot partition/);
  // A pack has no kernel options.
  assert.deepEqual(logins(entries(), filesIn(root)), []);
});

test('early boot has no shell and accepts no path without a reason', t => {
  const { root, write, entries } = tree(t);
  write('/usr/lib/systemd/systemd', elf(), 0o755);
  write('/usr/bin/bash', elf(), 0o755);
  write(`${units}/initrd-switch-root.service`, '[Service]\nExecStart=systemctl switch-root\n');
  write('/usr/bin/systemctl', elf(), 0o755);
  const early = [...earlyFiles(root, entries()).keys()];
  assert.deepEqual(early.sort(), ['/usr/bin/systemctl', '/usr/lib/systemd/system/initrd-switch-root.service', '/usr/lib/systemd/systemd']);
  const module = 'kernel/drivers/nvme/host/nvme.ko.xz';
  write('/usr/lib/firmware/ql1280_fw.bin', 'firmware');
  const paths = ['usr/lib/firmware', 'usr/lib/firmware/ql1280_fw.bin', 'usr/lib/firmware/other.bin', 'usr', 'usr/lib', 'usr/lib/systemd', 'usr/lib/systemd/systemd', 'sysroot', `usr/lib/modules/6.12/${module}`,
    'usr/lib/modules/6.12/kernel/fs/xfs/xfs.ko.xz', 'usr/bin/bash'];
  assert.deepEqual(unexpectedEarlyPaths(root, entries(), '6.12', new Set([module]), paths),
    ['/usr/lib/firmware/other.bin', '/usr/lib/modules/6.12/kernel/fs/xfs/xfs.ko.xz', '/usr/bin/bash']);
});

const drivers = {
  nvme: 'kernel/drivers/nvme/host/nvme.ko.xz', nic: 'kernel/drivers/net/ethernet/realtek/r8169.ko.xz',
  phy: 'kernel/drivers/net/phy/realtek/realtek.ko.xz', rare: 'kernel/drivers/net/ethernet/intel/ice/ice.ko.xz',
  wifi: 'kernel/drivers/net/wireless/intel/iwlwifi/iwlwifi.ko.xz', helper: 'kernel/drivers/gnss/gnss.ko.xz',
  sound: 'kernel/sound/soundcore.ko.xz', crc: 'kernel/crypto/crc32c_generic.ko.xz',
};
function moduleIndex(write, dependencies = {}, softdep = '', alias = '') {
  const lines = Object.entries(drivers).map(([name, path]) => `${path}: ${(dependencies[name] ?? []).map(key => drivers[key]).join(' ')}`);
  write('/usr/lib/modules/6.12/modules.dep', `${lines.join('\n')}\n`);
  write('/usr/lib/modules/6.12/modules.softdep', `# comment\n${softdep}`);
  write('/usr/lib/modules/6.12/modules.alias', `# comment\n${alias}`);
}

test('puts every driver in the core image, a pack or neither, with what it loads', t => {
  const { root, write } = tree(t);
  moduleIndex(write, { rare: ['helper', 'nvme'], nvme: ['crc'] }, 'softdep r8169 pre: realtek\n');
  const plan = planDrivers(root, '6.12');
  assert.deepEqual([...plan.boot].sort(), [drivers.crc, drivers.nvme].sort());
  for (const name of ['nvme', 'nic', 'phy', 'crc']) assert.ok(plan.core.has(drivers[name]), name);
  // The pack brings an otherwise excluded helper, and nothing the core has.
  assert.deepEqual([...plan.packs.get('network')].sort(), [drivers.rare, drivers.helper].sort());
  assert.deepEqual([...plan.packs.get('wifi')], [drivers.wifi]);
  assert.equal(plan.excluded, 2);
  assert.ok(driverGroup(drivers.sound).reason);
});

test('early boot has every controller of a disk inside the machine', () => {
  const group = path => driverGroup(`kernel/drivers/${path}.ko.xz`).group;
  for (const path of ['ata/ahci', 'ata/sata_sil24', 'ata/pata_atiixp', 'nvme/host/nvme', 'scsi/megaraid/megaraid_sas', 'scsi/isci/isci',
    'scsi/mvsas/mvsas', 'scsi/sym53c8xx_2/sym53c8xx', 'message/fusion/mptspi', 'scsi/ipr', 'usb/host/uhci-hcd', 'usb/host/xhci-pci',
    'mmc/host/sdhci-iproc', 'block/virtio_blk']) assert.equal(group(path), 'boot', path);
  for (const path of ['nvme/host/nvme-tcp', 'scsi/iscsi_tcp', 'scsi/qla2xxx/qla2xxx', 'scsi/st', 'md/raid1']) assert.equal(group(path), 'storage', path);
});

test('follows a soft dependency by alias and refuses a driver without a rule', t => {
  const { root, write } = tree(t);
  moduleIndex(write, {}, 'softdep iwlwifi pre: sound-service\n', 'alias sound-service soundcore\nalias pci:v0000* nvme\n');
  assert.deepEqual([...planDrivers(root, '6.12').packs.get('wifi')].sort(), [drivers.wifi, drivers.sound].sort());
  write('/usr/lib/modules/6.12/modules.dep', 'kernel/new-subsystem/thing.ko.xz:\n');
  assert.throws(() => planDrivers(root, '6.12'), /without a rule.*\n.*new-subsystem\/thing/);
});

test('takes the newest firmware a driver accepts and replaces links that leave the directory', t => {
  const { root, write, link, entries } = tree(t);
  const firmware = '/usr/lib/firmware';
  write(`/usr/lib/modules/6.12/${drivers.wifi}`, 'module');
  for (const name of ['iwlwifi-cc-a0-72.ucode', 'iwlwifi-cc-a0-77.ucode', 'iwlwifi-cc-a0-83.ucode', 'iwlwifi-cc-a0.pnvm', 'unused.bin', 'real.bin']) {
    write(`${firmware}/${name}`, name);
  }
  link(`${firmware}/near.bin`, 'real.bin');
  link(`${firmware}/regulatory.db`, '/etc/alternatives/regulatory.db');
  link('/etc/alternatives/regulatory.db', '/lib/firmware/regulatory.db-debian');
  write(`${firmware}/regulatory.db-debian`, 'rules');
  write('/bin/modinfo', `#!/bin/sh
printf 'filename:       %s\\0' "$2"
printf 'firmware=%s\\0' iwlwifi-cc-a0-80.ucode near.bin regulatory.db absent.bin
`, 0o755);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = join(root, 'bin') + delimiter + path;
  const selected = selectFirmware(root, entries(), '6.12', new Set([drivers.wifi]));
  assert.deepEqual(selected.files, ['iwlwifi-cc-a0-77.ucode', 'iwlwifi-cc-a0.pnvm', 'near.bin', 'real.bin', 'regulatory.db']
    .map(name => `${firmware}/${name}`));
  assert.deepEqual([...selected.copies], [[`${firmware}/regulatory.db`, `${firmware}/regulatory.db-debian`]]);
  assert.deepEqual(selected.missing, ['absent.bin']);
  write(`${firmware}/dangling-target`, '');
  rmSync(join(root, firmware, 'real.bin'));
  assert.throws(() => selectFirmware(root, entries(), '6.12', new Set([drivers.wifi])), /link without its file: near\.bin/);
});

test('a Rust program comes with the license texts of its libraries', t => {
  const { root, write } = tree(t);
  const library = (name, dependencies = [], kind = 'lib') => ({ id: name, name, version: '1.0.0', license: 'MIT', dependencies,
    manifest_path: join(root, name, 'Cargo.toml'), targets: [{ kind: [kind] }] });
  const packages = [library('program', ['used', 'macro', 'tests'], 'bin'), library('used', ['deep']), library('deep'), library('macro', ['only-macro'], 'proc-macro'),
    library('only-macro'), library('tests')];
  const nodes = packages.map(({ id, dependencies }) => ({ id, deps: dependencies.map(pkg => ({ pkg, dep_kinds: [{ kind: pkg === 'tests' ? 'dev' : null }] })) }));
  write('/metadata', JSON.stringify({ packages, resolve: { root: 'program', nodes } }));
  write('/bin/cargo', `#!/bin/sh\ncat '${root}/metadata'\n`, 0o755);
  write('/used/LICENSE-MIT', 'the same text\n');
  write('/used/NOTICE', 'a notice\n');
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('rust-licenses.mjs', import.meta.url)), root, 'any'],
    { encoding: 'utf8', env: { ...process.env, PATH: `${root}/bin${delimiter}${process.env.PATH}` } });
  write('/deep/README', '');
  assert.match(run().stderr, /No license text for deep 1\.0\.0/);
  write('/deep/COPYING', 'the same text');
  const { status, stdout } = run();
  assert.equal(status, 0);
  assert.match(stdout, /^deep 1\.0\.0, used 1\.0\.0\n\nthe same text$/m);
  assert.match(stdout, /a notice/);
  assert.doesNotMatch(stdout, /macro|tests/);
});
