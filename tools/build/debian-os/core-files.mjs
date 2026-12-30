// Which files of the staged Debian system the core image keeps, and why.
//
// Debian packages bring far more than a node uses. Only a file that matches a
// rule below stays, together with the libraries that the kept programs load.
// Every rule names the need it serves:
//
//   start             start the machine
//   network           reach the network
//   run               run Canaveral
//   update            update itself
//   install-runtimes  install runtime and driver add-ons
//
// The finished image is checked against the same rules, so a file or program
// that nobody gave a reason fails the build.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isElf, readElf } from './elf.mjs';

const any = (...names) => names.join('|');
const program = (...names) => new RegExp(`^/usr/s?bin/(?:${any(...names)})$`);
const service = (...names) => new RegExp(`^/usr/lib/systemd/(?:${any(...names)})$`);

const rules = [
  // The system layout.
  [/^\/(?:bin|sbin|lib|lib64|init)$/, 'start', 'Standard locations of programs and libraries'],
  [/^\/(?:etc|usr\/lib)\/(?:os-release|ld\.so\.(?:conf|cache))$|^\/etc\/ld\.so\.conf\.d\//, 'start', 'Release name and library locations'],
  [/^\/usr\/lib(?:64|\/[a-z0-9_]+-linux-gnu)?\/(?:ld-linux-[^/]+\.so\.\d|libgcc_s\.so\.1)$/, 'start', 'Dynamic loader, and the unwinder that the C library loads by name'],
  [/^\/etc\/(?:passwd|group|shadow|gshadow|nsswitch\.conf|host\.conf|machine-id|fstab|mtab)$/, 'start', 'System accounts, name lookups and mounts'],
  [/^\/usr\/lib\/(?:sysusers|tmpfiles)\.d\/(?:basic|canaveral-(?:core|screen)|credstore|dbus|debian|debian-udev|journal-nocow|legacy|static-nodes-permissions|systemd|systemd-journal|systemd-network|systemd-resolve|systemd-timesync|systemd-tmp|tmp|var)\.conf$/, 'start', 'Accounts and directories that services expect on an empty state partition'],
  [/^\/usr\/lib\/sysctl\.d\//, 'start', 'Kernel settings'],

  [/^\/usr\/bin\/systemd-repart$|^\/usr\/lib\/repart\.d\/30-var\.conf$/, 'start', 'Give the state partition the rest of the disk'],
  [service('systemd-growfs'), 'start', 'Give the state partition the rest of the disk'],

  // Service management and logs.
  [service('systemd', 'systemd-executor', 'systemd-shutdown', 'systemd-journald', 'systemd-remount-fs', 'systemd-sysctl',
    'systemd-random-seed', 'systemd-fsck', 'systemd-update-done', 'systemd-sysroot-fstab-check'), 'start', 'Service manager, mounts and logs'],
  [service('systemd-logind'), 'start', 'Clean shutdown from the power button'],
  [service('systemd-modules-load', 'systemd-udevd'), 'start', 'Load drivers for the hardware that is present'],
  [/^\/usr\/lib\/systemd\/system-generators\/systemd-fstab-generator$/, 'start', 'Mounts from fstab'],
  [/^\/usr\/lib\/systemd\/(?:system-preset|system\.conf\.d|journald\.conf\.d)\/|^\/etc\/systemd\/(?:(?:system|journald|logind|networkd|resolved|timesyncd)\.conf$|system\/)/, 'start', 'Settings and enabled services'],
  [/^\/usr\/lib\/systemd\/system\//, 'start', 'Services of the kept programs'],
  [program('systemctl', 'journalctl', 'systemd-tmpfiles', 'systemd-sysusers', 'systemd-machine-id-setup'), 'start', 'Service control, logs and first-boot setup'],
  [program('mount', 'umount', 'losetup', 'fsck', 'fsck.fat', 'fsck.vfat'), 'start', 'Mount and check file systems'],
  [program('dbus-daemon'), 'run', 'System bus between the service manager and Canaveral'],
  [/^\/usr\/share\/dbus-1\/(?:system\.conf|(?:system\.d|system-services)\/org\.freedesktop\.(?:systemd1|login1|network1|resolve1|timesync1)\.[a-z]+)$/, 'run', 'System bus access rules'],

  // Drivers.
  [program('sha256sum', 'cut', 'mkdir', 'rm'), 'start', 'Check the driver packs'],
  [program('udevadm', 'kmod', 'modprobe', 'lsmod'), 'start', 'Find hardware and load its drivers'],
  [/^\/etc\/udev\/udev\.conf$|^\/usr\/lib\/modprobe\.d\//, 'start', 'Driver settings'],
  [/^\/usr\/lib\/udev\/(?:rules\.d\/(?:50-udev-default|60-(?:block|input-id|persistent-storage|serial|infiniband)|61-canaveral-disk|70-power-switch|73-special-net-names|75-net-description|80-(?:debian-compat|drivers|net-setup-link)|81-net-dhcp|82-canaveral-wifi|99-systemd)\.rules|ata_id|scsi_id)$/, 'start', 'Name disks and network ports, find the power button, and load drivers'],
  [/^\/usr\/lib\/modules\/[^/]+\/modules\.(?:builtin(?:\.bin|\.modinfo|\.alias\.bin)?|dep(?:\.bin)?|alias(?:\.bin)?|symbols\.bin|softdep|devname|order)$/, 'start', 'Driver index, also for the driver packs'],
  // Which drivers and firmware may stay is decided in drivers.mjs.
  [/^\/usr\/lib\/modules\/[^/]+\/kernel\/.+\.ko(?:\.xz)?$/, 'start', 'Core drivers'],
  [/^\/usr\/lib\/firmware\//, 'start', 'Firmware of the core drivers'],

  // The checked system partition.
  [service('systemd-veritysetup', 'system-generators/systemd-veritysetup-generator'), 'start', 'Check the system partition while it is read'],
  [program('dmsetup'), 'start', 'Tells the device mapper that a checked partition is ready'],
  [program('chroot'), 'start', 'Tries the system before early boot hands over to it'],
  [/^\/usr\/lib\/udev\/rules\.d\/(?:55-dm|60-persistent-storage-dm|95-dm-notify)\.rules$/, 'start', 'Names of checked partitions'],

  // The encrypted data.
  [program('systemd-cryptsetup'), 'start', 'Unlock the data of the machine'],
  [service('systemd-pcrextend', 'system-generators/systemd-tpm2-generator'), 'start', 'Wait for the security chip, and close it when the data is unlocked'],
  [/^\/usr\/lib\/[a-z0-9_]+-linux-gnu\/libtss2-(?:esys|mu|rc|tcti-device)\.so\.\d+$/, 'start', 'Talk to the security chip. systemd loads these by name'],

  // Network.
  [service('systemd-networkd', 'systemd-networkd-wait-online', 'systemd-network-generator'), 'network', 'Network setup'],
  [program('networkctl'), 'network', 'Network setup'],
  [/^\/usr\/lib\/systemd\/network\/(?:80-canaveral-(?:dhcp|wifi)\.network|(?:73-usb-net-by-mac|99-default)\.link)$/, 'network', 'Automatic addresses and stable port names'],

  [service('systemd-timesyncd', 'systemd-time-wait-sync'), 'network', 'Set the clock, which certificates and signed updates depend on'],
  [program('timeout'), 'network', 'Wait for the right time no longer than necessary'],

  // Canaveral.
  [/^\/(?:usr\/lib|etc)\/canaveral-core\//, 'run', 'The Canaveral daemon and its settings'],
  [/^\/usr\/lib\/canaveral-os\//, 'update', 'Finds the disk of this system, sets up its connection, joins a cluster, installs updates, and decides whether a new release works and which driver packs load'],
  [service('systemd-resolved'), 'run', 'DNS servers of the network'],
  [/^\/etc\/resolv\.conf$|^\/usr\/lib\/systemd\/resolved\.conf\.d\//, 'run', 'DNS servers of the network'],
  [/^\/etc\/ssl\/certs\/ca-certificates\.crt$/, 'run', 'Certificate authorities for registries and updates'],
  [program('nsenter', 'setpriv'), 'run', 'Set up container networks, and start the virtual machine supervisor with fewer rights'],
  [program('systemd-run'), 'run', 'Runs a command as the daemon does, for the health check'],

  // Updates and add-ons.
  [service('systemd-sysupdate', 'systemd-pull'), 'update', 'Download and install a release'],
  [program('gpg'), 'update', 'Checks who signed an update list'],
  [program('flock'), 'update', 'One update at a time'],
  [/^\/usr\/lib\/systemd\/import-pubring\.gpg$/, 'update', 'Place where the updater shows the keys of the track'],
  [/^\/usr\/lib\/systemd\/(?:systemd-bless-boot|system-generators\/systemd-bless-boot-generator)$/, 'update', 'Mark a release as working after its health check'],
  [program('bootctl'), 'update', 'Keep the boot loader current'],
  [/^\/usr\/lib\/systemd\/boot\/efi\/systemd-boot[a-z0-9]+\.efi\.signed$/, 'update', 'Keep the boot loader current'],
  [program('find', 'tar', 'mktemp', 'readlink', 'chmod'), 'install-runtimes', 'Check and stage runtime extensions'],
  [program('systemd-sysext'), 'install-runtimes', 'Activate runtime and driver add-ons'],

  // The scripts of the system. Nothing connects this shell to a person.
  [program('sh', 'dash', 'findmnt', 'grep', 'sed', 'seq', 'sleep', 'cat', 'ln', 'mv'), 'start', 'Scripts that open the data, find the disk and check a new release'],
  [program('date', 'head', 'sort', 'sync', 'tail', 'tr', 'uname'), 'update', 'Scripts that install a release'],
  [program('df'), 'run', 'Room on the disk. Without it canaverald reports an unhealthy node'],

  [/^\/usr\/share\/(?:doc\/[^/]+(?:\/copyright)?|common-licenses\/[^/]+)$/, 'start', 'License texts of the shipped packages'],
];

// Only an image for the lab has these: a root shell on the serial console, which
// the lab scripts use, and the programs that they call there.
export const labPrograms = ['bash', 'cp', 'dd', 'env', 'id', 'ls', 'stat', 'stty', 'touch', 'wc'];
const labRules = [
  [program(...labPrograms), 'lab', 'Root shell on the serial console'],
  [/^\/usr\/lib\/systemd\/system-generators\/systemd-getty-generator$/, 'lab', 'Start the serial console'],
];
const labServices = /\/serial-getty@/;

// Services that would only fail or do nothing without the files left out.
const unusedServices = /^\/(?:usr\/lib|etc)\/systemd\/system\/(?:[^/]+\.(?:wants|requires)\/)?(?:systemd-(?:journal-catalog-update|pcr[a-z-]*|tpm2-[a-z-]+|confext|hibernate[a-z-]*|suspend[a-z-]*|hybrid-sleep|ask-password-[a-z]+|initctl|journald-varlink)|getty@|console-getty|container-getty@|user(?:-runtime-dir)?@|capsule@|debug-shell|rc-local|initrd-[a-z-]+)[^/]*(?:\/|$)/;

// Somebody at the keyboard may only change the connection, not restart a node.
const keyboardRestart = /\/ctrl-alt-del\.target$/;

const unitFile = /^\/(?:usr\/lib|etc)\/systemd\/system\//;
// The lab overrides the program of the first one. The program of the second one
// is in the system extension that only the install medium has.
const elsewhere = /\/(?:serial-getty@|canaveral-setup)\.service$/;
const outside = /^\/(?:dev|proc|run|sys|var)(?:\/|$)/;

const merged = path => path.replace(/^\/(bin|sbin|lib|lib64)\//, '/usr/$1/');

// Returns a map from each kept path to { need, reason }.
export const coreFiles = (root, entries, { lab = false } = {}) => select(root, entries, lab ? [...rules, ...labRules] : rules,
  path => !unusedServices.test(path) && !keyboardRestart.test(path) && (lab || !labServices.test(path)));

// Programs that only a machine with that pack needs, by the name that others
// call them. The pack `setup` is the installer, which only the install medium has.
export const packPrograms = {
  wifi: { wpa_supplicant: 'wpa_supplicant' },
  setup: { 'mkfs.ext4': 'mke2fs', 'mkfs.vfat': 'mkfs.fat', 'systemd-cryptenroll': 'systemd-cryptenroll' },
};

// The programs of a pack with the libraries that the core image does not have:
// from each path in the staged system to its place in the pack.
export function packFiles(root, entries, name) {
  const programs = Object.entries(packPrograms[name] ?? {});
  if (!programs.length) return new Map();
  const core = coreFiles(root, entries);
  const found = select(root, entries, [[program(...programs.map(([, file]) => file)), 'run', 'Used by this pack']], () => true);
  const places = new Map();
  for (const path of found.keys()) {
    const own = programs.find(([, file]) => program(file).test(path))?.[0];
    if (own || !core.has(path)) places.set(path, `/usr/lib/canaveral-${name}/${own ?? `lib/${posix.basename(path)}`}`);
  }
  for (const [, file] of programs) {
    if (![...places.keys()].some(path => program(file).test(path))) throw new Error(`The system has no ${file} for the pack ${name}`);
  }
  return places;
}

function select(root, entries, rules, wanted) {
  const files = new Map(entries.filter(({ type }) => type !== 'directory').map(entry => [entry.path, entry]));
  const directories = new Set(entries.filter(({ type }) => type === 'directory').map(({ path }) => path));
  const kept = new Map();
  for (const path of files.keys()) {
    const rule = rules.find(([pattern]) => pattern.test(path));
    if (rule && wanted(path)) kept.set(path, { need: rule[1], reason: rule[2] });
  }

  // Follow each kept program to its libraries, and each link to its file.
  const host = path => join(root, path.slice(1));
  const libraryDirectories = [...directories].filter(path =>
    /^\/usr\/lib(?:64|\/[a-z0-9_]+-linux-gnu(?:\/systemd)?)?$/.test(path));
  const library = name => libraryDirectories.map(directory => `${directory}/${name}`).find(path => files.has(path));
  const target = path => merged(posix.resolve(posix.dirname(path), files.get(path).target));
  const missing = new Set();
  for (const [path, why] of kept) {
    const entry = files.get(path);
    const add = found => { if (!kept.has(found)) kept.set(found, why); };
    if (entry.type === 'symlink') {
      // Unit links are judged below, once it is known which services stay.
      if (!unitFile.test(path) && files.has(target(path))) add(target(path));
      continue;
    }
    if (path.endsWith('.efi') || /\/(?:modules|firmware|doc)\//.test(path)) continue;
    if (isElf(host(path))) {
      const { needed, optional } = readElf(host(path));
      for (const name of needed) {
        const found = library(name);
        if (found) add(found);
        else missing.add(`${path} needs ${name}`);
      }
      for (const { soname, priority } of optional) {
        const found = priority !== 'suggested' && soname.map(library).find(Boolean);
        if (found) add(found);
      }
    } else if (entry.executable) {
      const interpreter = /^#!\s*(\/\S+)/.exec(readFileSync(host(path), 'latin1').slice(0, 256))?.[1];
      if (interpreter && !kept.has(merged(interpreter))) missing.add(`${path} needs ${interpreter}`);
    }
  }
  if (missing.size) throw new Error(`Missing from the core image:\n${[...missing].join('\n')}`);

  // Drop services whose program is gone, then whatever pointed at them.
  const programs = path => [...readFileSync(host(path), 'utf8').matchAll(/^Exec(?:Start|StartPre)=[-@:+!|]*(\S+)/gm)].map(match => match[1]);
  const present = name => (name.startsWith('/') ? [merged(name)] : [`/usr/bin/${name}`, `/usr/sbin/${name}`])
    .some(path => kept.has(path) || kept.has(path.replace('/usr/sbin/', '/usr/bin/')));
  for (const path of [...kept.keys()]) {
    if (unitFile.test(path) && files.get(path).type === 'file' && !elsewhere.test(path) &&
        !programs(path).every(present)) kept.delete(path);
  }
  const units = '/usr/lib/systemd/system/';
  for (let before = -1; before !== kept.size;) {
    before = kept.size;
    for (const path of [...kept.keys()]) {
      if (files.get(path).type === 'symlink') {
        const to = target(path);
        if (!kept.has(to) && !directories.has(to) && !outside.test(to)) kept.delete(path);
      } else if (path.startsWith(units)) {
        const name = path.slice(units.length);
        const activated = /^([^/]+)\.(?:socket|timer|path)$/.exec(name)?.[1];
        const extended = /^([^/]+)\.d\//.exec(name)?.[1];
        const service = readActivated(path, activated);
        if ((service && files.has(units + service) && !kept.has(units + service)) ||
            (extended && files.has(units + extended) && !kept.has(units + extended))) kept.delete(path);
      }
    }
  }
  return kept;

  function readActivated(path, name) {
    if (!name) return undefined;
    return /^(?:Service|Unit)=(\S+)$/m.exec(readFileSync(host(path), 'utf8'))?.[1] ??
      (files.has(`${units}${name}@.service`) ? `${name}@.service` : `${name}.service`);
  }
}

// The part that finds and mounts the system partition. It runs from memory,
// inside the boot file, and has no shell.
const early = [
  /^\/(?:bin|sbin|lib|lib64|init)$/,
  /^\/(?:etc|usr\/lib)\/(?:os-release|ld\.so\.(?:conf|cache))$|^\/etc\/(?:ld\.so\.conf\.d\/|(?:passwd|group|nsswitch\.conf)$)/,
  /\/(?:ld-linux-[^/]+\.so\.\d|libgcc_s\.so\.1)$/,
  service('systemd', 'systemd-executor', 'systemd-shutdown', 'systemd-journald', 'systemd-udevd', 'systemd-modules-load',
    'systemd-sysroot-fstab-check', 'systemd-fsck', 'system-generators/systemd-fstab-generator',
    'systemd-veritysetup', 'system-generators/systemd-veritysetup-generator'),
  program('systemctl', 'journalctl', 'systemd-tmpfiles', 'udevadm', 'kmod', 'modprobe', 'mount', 'umount', 'fsck', 'dmsetup', 'chroot'),
  /^\/usr\/lib\/udev\/(?:rules\.d\/(?:50-udev-default|55-dm|60-(?:block|persistent-storage(?:-dm)?)|61-canaveral-disk|80-drivers|95-dm-notify|99-systemd)\.rules|ata_id|scsi_id)$/,
  /^\/etc\/udev\/udev\.conf$|^\/usr\/lib\/modprobe\.d\//,
  /^\/usr\/lib\/tmpfiles\.d\/static-nodes-permissions\.conf$/,
].map(pattern => [pattern, 'start', 'Find and mount the system partition']);
const earlyServices = /^\/usr\/lib\/systemd\/system\/(?:[^/]+\.wants\/)?(?:initrd(?:-[a-z-]+)?\.(?:target|service)|initrd-udevadm-cleanup-db\.service|(?:basic|sysinit|sockets|timers|paths|slices|local-fs|local-fs-pre|swap|umount|shutdown|final|reboot|poweroff|halt|emergency)\.target|systemd-(?:udevd|udev-trigger|journald|tmpfiles-setup-dev|tmpfiles-setup-dev-early|modules-load|fsck@|fsck-root|reboot|poweroff|halt)\.service|systemd-(?:udevd-control|udevd-kernel|journald|journald-dev-log)\.socket|kmod-static-nodes\.service|(?:veritysetup(?:-pre)?|blockdev@)\.target|system-systemd\\x2dveritysetup\.slice)$/;

export const earlyFiles = (root, entries) =>
  select(root, entries, [...early, [earlyServices, 'start', 'Services of early boot']], () => true);

// Paths of early boot that nobody gave a reason. Its files are copies of the
// core image, firmware included, apart from the few that split.mjs writes.
export function unexpectedEarlyPaths(root, entries, release, modules, paths) {
  const allowed = new Set([...earlyFiles(root, entries).keys(), ...[...modules].map(module => `/usr/lib/modules/${release}/${module}`),
    '/etc/initrd-release', '/usr/lib/systemd/system/emergency.service', '/usr/lib/modules-load.d/root.conf',
    '/usr/lib/systemd/system/systemd-veritysetup@root.service.d/root.conf',
    '/usr/lib/systemd/system/initrd-switch-root.service.d/check.conf']);
  const firmware = new Set(entries.map(({ path }) => path).filter(path => path.startsWith('/usr/lib/firmware')));
  const parents = new Set([...allowed].flatMap(path => path.split('/').map((_, index, parts) => parts.slice(0, index).join('/'))));
  return paths.map(path => `/${path}`).filter(path => !allowed.has(path) && !parents.has(path) && !firmware.has(path) && !earlyServices.test(path) &&
    !/^\/(?:dev|proc|run|sys|sysroot|tmp|var)$|^\/usr\/lib\/modules\/[^/]+\/modules\.[a-z.]+$/.test(path));
}
