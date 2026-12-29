// Turns the staged Debian system into the core image, its early-boot part and
// the driver packs. Runs as an mkosi finalize script, before mkosi writes the
// system partition and the boot file:
//
//   node split.mjs ROOT OUTPUT_DIRECTORY ARTIFACT_DIRECTORY
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { coreFiles, earlyFiles, packFiles } from './core-files.mjs';
import { planDrivers } from './drivers.mjs';
import { selectFirmware } from './firmware.mjs';
import { rootEntries } from './inventory.mjs';

const [root, output, artifacts] = process.argv.slice(2);
if (!artifacts) throw new Error('Usage: split.mjs ROOT OUTPUT_DIRECTORY ARTIFACT_DIRECTORY');
// Captured before mkosi removed the package database.
const { packages } = JSON.parse(readFileSync(join(output, 'inventory.json'), 'utf8'));
const owners = new Map(packages.flatMap(entry => (entry.stagedPaths ?? []).map(path => [path, entry])));
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` } });
const inside = path => join(root, path.slice(1));
const work = mkdtempSync(join(tmpdir(), 'split-'));

const copy = (path, to, from = path) => {
  const target = join(to, path.slice(1));
  mkdirSync(dirname(target), { recursive: true });
  cpSync(inside(from), target, { verbatimSymlinks: true, preserveTimestamps: true });
};

// The license texts of the packages that own the given files.
const notices = paths => {
  const names = new Set(paths.map(path => owners.get(path)?.name).filter(Boolean));
  const found = new Set();
  for (const name of names) {
    const directory = `/usr/share/doc/${name}`;
    const entry = byPath.get(directory);
    if (entry?.type === 'symlink') {
      found.add(directory);
      names.add(entry.target.split('/').at(-1));
    } else if (byPath.has(`${directory}/copyright`)) found.add(`${directory}/copyright`);
    else throw new Error(`No license text for ${name}`);
  }
  return found;
};

const releases = readdirSync(inside('/usr/lib/modules'));
if (releases.length !== 1) throw new Error(`Expected one kernel, found: ${releases.join(', ')}`);
const [release] = releases;
const tree = `/usr/lib/modules/${release}/`;
const version = /^IMAGE_VERSION="?([^"\n]+)"?$/m.exec(readFileSync(inside('/usr/lib/os-release'), 'utf8'))?.[1];
if (!version) throw new Error('The staged system has no IMAGE_VERSION');

// 1. Drivers. Index what the core image and the packs hold together, so that a
// pack needs no index of its own.
const plan = planDrivers(root, release);
const entries = rootEntries(root);
const byPath = new Map(entries.map(entry => [entry.path, entry]));
const shipped = new Set([...plan.core, ...[...plan.packs.values()].flatMap(modules => [...modules])]);
for (const { path } of entries) {
  if (/\.ko(?:\.xz)?$/.test(path) && path.startsWith(tree) && !shipped.has(path.slice(tree.length))) rmSync(inside(path));
}
run('depmod', '-b', root, release);

// 2. Driver packs, each a system extension for exactly this release.
const report = { version, release, excludedDrivers: plan.excluded, packs: {} };
const digests = [];
const coreFirmware = selectFirmware(root, entries, release, plan.core);
// The installer has no drivers. The build puts the parts from this repository here.
const installer = join(process.env.SRCDIR, 'mkosi.setup');
const packs = [...plan.packs, ...existsSync(installer) ? [['setup', new Set()]] : []];
for (const [name, modules] of packs) {
  const pack = join(work, name);
  const firmware = selectFirmware(root, entries, release, modules);
  const files = firmware.files.filter(path => !coreFirmware.files.includes(path));
  for (const module of modules) copy(tree + module, pack);
  const programs = packFiles(root, entries, name);
  for (const path of [...files, ...notices([...files, ...programs.keys()])]) copy(path, pack, firmware.copies.get(path));
  for (const [path, place] of programs) copy(place, pack, path);
  if (name === 'setup') {
    copy('/usr/lib/canaveral-setup/mke2fs.conf', pack, '/etc/mke2fs.conf');
    cpSync(installer, join(pack, 'usr/lib/canaveral-setup'), { recursive: true });
  }
  const image = `canaveral-${name}_${version}`;
  const releaseFile = join(pack, 'usr/lib/extension-release.d', `extension-release.${image}`);
  mkdirSync(dirname(releaseFile), { recursive: true });
  writeFileSync(releaseFile, `ID=debian\nSYSEXT_LEVEL=${version}\nARCHITECTURE=${process.env.ARCHITECTURE}\n`);
  run('mkfs.erofs', '--quiet', '-zzstd,level=15', '-C65536', '-T0', '-U', 'clear', '--all-root',
    join(output, `${image}.raw`), pack);
  digests.push(`${createHash('sha256').update(readFileSync(join(output, `${image}.raw`))).digest('hex')}  ${image}.raw\n`);
  report.packs[name] = { modules: modules.size, firmware: files.length, missingFirmware: firmware.missing };
}
// The sealed system partition says what an intact pack looks like.
writeFileSync(inside('/usr/lib/canaveral-os/driver-packs.sha256'), digests.join(''));
// The install medium loads all packs, and finds out here which ones a machine needs.
const moduleName = path => path.split('/').at(-1).replace(/\.ko(?:\.xz)?$/, '');
writeFileSync(inside('/usr/lib/canaveral-os/driver-packs.modules'),
  [...plan.packs].flatMap(([name, modules]) => [...modules].map(module => `${name} ${moduleName(module)}\n`)).sort().join(''));
writeFileSync(inside('/usr/lib/os-release'), `SYSEXT_LEVEL=${version}\n`, { flag: 'a' });
for (const modules of plan.packs.values()) {
  for (const module of modules) rmSync(inside(tree + module), { force: true });
}
for (const { path, type } of entries) {
  if (type !== 'directory' && path.startsWith('/usr/lib/firmware/') && !coreFirmware.files.includes(path)) rmSync(inside(path));
}

// 3. Early boot, copied from the same files.
const initrd = join(work, 'initrd');
const staged = rootEntries(root);
for (const path of earlyFiles(root, staged).keys()) copy(path, initrd);
for (const module of plan.boot) copy(tree + module, initrd);
const bootFirmware = selectFirmware(root, staged, release, plan.boot);
for (const path of bootFirmware.files) copy(path, initrd, bootFirmware.copies.get(path));
for (const name of ['modules.builtin', 'modules.builtin.modinfo', 'modules.order']) copy(tree + name, initrd);
run('depmod', '-b', initrd, release);
for (const directory of ['dev', 'proc', 'run', 'sys', 'sysroot', 'tmp', 'var']) mkdirSync(join(initrd, directory));
if (!existsSync(join(initrd, 'init'))) symlinkSync('usr/lib/systemd/systemd', join(initrd, 'init'));
symlinkSync('os-release', join(initrd, 'etc/initrd-release'));
// Nobody can type here. Restarting uses up one of the tries of a new release,
// so the machine ends up on the release that worked.
writeFileSync(join(initrd, 'usr/lib/systemd/system/emergency.service'), `[Unit]
Description=Restart after a failed start
DefaultDependencies=no

[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl --force reboot
`);
// The checked system partition needs its driver first. When it can't be opened,
// restart at once instead of waiting for it.
const early = (path, text) => {
  mkdirSync(dirname(join(initrd, path)), { recursive: true });
  writeFileSync(join(initrd, path), text);
};
early('usr/lib/modules-load.d/root.conf', 'dm-verity\n');
early('usr/lib/systemd/system/systemd-veritysetup@root.service.d/root.conf', `[Unit]
After=systemd-modules-load.service
OnFailure=emergency.target
OnFailureJobMode=replace-irreversibly
`);
// When the system on the disk cannot start, systemd gives whoever is at the
// machine a shell as root instead. One damaged block is enough for that. So
// start it here first, only to say its version. What the kernel reads for that
// stays in memory, and after that the real start cannot fail in this way.
early('usr/lib/systemd/system/initrd-switch-root.service.d/check.conf', `[Service]
ExecStartPre=/usr/sbin/chroot /sysroot /usr/lib/systemd/systemd --version
`);
mkdirSync(join(artifacts, 'io.mkosi.initrd'), { recursive: true });
execFileSync('sh', ['-euc', `cd "$1"; find . -mindepth 1 -print0 | LC_ALL=C sort -z |
  cpio --create --null --format=newc --reproducible --renumber-inodes --owner=0:0 --quiet > "$2/core.cpio"
  zstd -q -19 -T0 --rm "$2/core.cpio" -o "$3"`, 'sh', initrd, work, join(artifacts, 'io.mkosi.initrd/core.initrd')],
{ stdio: 'inherit' });

// 4. The core image. Only the lab build puts the root console here.
const lab = existsSync(join(process.env.SRCDIR, 'mkosi.lab'));
const kept = coreFiles(root, staged, { lab });
if (lab) writeFileSync(inside('/usr/lib/os-release'), 'VARIANT_ID=lab\n', { flag: 'a' });
const isNotice = path => path.startsWith('/usr/share/doc/');
const needed = notices([...kept.keys()].filter(path => !isNotice(path)));
for (const path of kept.keys()) if (isNotice(path) && !needed.has(path)) kept.delete(path);
// A file that this repository adds must not disappear without a word.
for (const { path, type } of rootEntries(join(process.env.SRCDIR, 'mkosi.extra'))) {
  if (type !== 'directory' && !kept.has(path)) throw new Error(`Add a rule in core-files.mjs for ${path}`);
}
// mkosi still makes the boot file from the kernel and the stub. Neither goes
// to the system partition.
const untouched = /^\/(?:boot|efi)\/|^\/usr\/lib\/modules\/[^/]+\/vmlinuz$|\/linux[a-z0-9]+\.efi\.stub$/;
for (const { path, type } of staged) {
  if (type !== 'directory' && !kept.has(path) && !untouched.test(path)) rmSync(inside(path));
}
const before = new Set(staged.filter(({ path, type }) => type === 'directory' && !staged.some(entry => dirname(entry.path) === path))
  .map(({ path }) => path));
for (const { path, type } of staged.toReversed()) {
  if (type === 'directory' && !before.has(path) && !untouched.test(`${path}/`) && !readdirSync(inside(path)).length) rmdirSync(inside(path));
}
const shippedPackages = new Map();
for (const [path, { need, reason }] of kept) {
  const owner = !isNotice(path) && owners.get(path);
  if (!owner) continue;
  if (!shippedPackages.has(owner)) {
    shippedPackages.set(owner, { name: owner.name, version: owner.version, bytes: 0, reasons: new Set() });
  }
  const entry = shippedPackages.get(owner);
  entry.bytes += byPath.get(path).bytes ?? 0;
  entry.reasons.add(`${need}: ${reason}`);
}
report.packages = [...shippedPackages.values()].map(entry => ({ ...entry, reasons: [...entry.reasons] }))
  .sort((a, b) => a.name.localeCompare(b.name));
report.lab = lab;
report.core = { modules: plan.core.size, firmware: coreFirmware.files, missingFirmware: coreFirmware.missing, files: kept.size };
writeFileSync(join(output, 'split.json'), JSON.stringify(report, null, 2));
rmSync(work, { recursive: true });
