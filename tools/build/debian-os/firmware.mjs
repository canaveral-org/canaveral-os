import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, matchesGlob, posix } from 'node:path';

// kmod -0 separates records with NUL. Each filename header is followed
// by key=value records. Check every header before assigning declarations.
function declarations(files) {
  const found = new Map();
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    const output = execFileSync('modinfo', ['-0', ...batch], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin:/sbin` },
    });
    let names;
    let index = 0;
    for (const field of output.split('\0')) {
      if (field.startsWith('filename:')) {
        const path = field.slice('filename:'.length).trimStart();
        if (path !== batch[index++]) throw new Error('Unexpected modinfo filename');
        names = new Set();
        found.set(path, names);
      } else if (field.startsWith('firmware=')) {
        if (!names || field === 'firmware=') throw new Error('Malformed modinfo firmware record');
        names.add(field.slice('firmware='.length));
      }
    }
    if (index !== batch.length || !output.endsWith('\0')) throw new Error('Incomplete modinfo output');
  }
  return found;
}

// Match recorded names only. Never open a firmware path supplied by a
// module or follow an extracted link. A pattern needs device-specific review.
function matches(entries, release, name) {
  if (/[*?\[]/.test(name)) return null;
  const paths = [];
  for (const base of ['/usr/lib/firmware', '/lib/firmware']) {
    for (const prefix of [`updates/${release}/`, 'updates/', `${release}/`, '']) {
      for (const suffix of ['', '.xz', '.zst']) {
        const file = entries.get(`${base}/${prefix}${name}${suffix}`);
        if (file && file.type !== 'directory') paths.push(file);
      }
    }
  }
  return paths;
}

export function reviewFirmware(root, entries, driverSets) {
  const tree = new Map(entries.map(entry => [entry.path, entry]));
  const base = realpathSync(root);
  const files = new Map();
  for (const { release, modules } of driverSets) {
    for (const module of modules) {
      const key = `${release}/${module}`;
      if (files.has(key)) continue;
      const paths = [`/usr/lib/modules/${key}`, `/lib/modules/${key}`].filter(p => tree.has(p));
      if (paths.length !== 1 || tree.get(paths[0]).type !== 'file') {
        throw new Error(`Expected one regular module file: ${key}`);
      }
      files.set(key, join(base, paths[0]));
    }
  }
  // Inspect a shared module once, then account for it in each candidate.
  const declared = declarations([...files.values()]);
  const review = [];
  for (const { release, group, modules } of driverSets) {
    const owners = new Map();
    for (const module of modules) {
      for (const name of declared.get(files.get(`${release}/${module}`))) {
        if (!owners.has(name)) owners.set(name, []);
        owners.get(name).push(module);
      }
    }
    for (const name of [...owners.keys()].sort()) {
      review.push({ release, group, name, modules: owners.get(name), matches: matches(tree, release, name) });
    }
  }
  return review;
}

// Drivers that load files they do not declare, or only by the start of a name.
const undeclared = [
  [/\/ath11k_pci\./, /^ath11k\/(?:QCA|QCN|WCN)/],
  [/\/ath12k\./, /^ath12k\/(?:QCN|WCN)/],
  [/\/ath10k_(?:pci|sdio|usb)\./, /^ath10k\/QCA/],
  [/\/brcmfmac\./, /^brcm\/brcmfmac/],
];
const versioned = /^((?:.*\/)?iwlwifi-.+-)(\d+)\.ucode$/;

// Returns the firmware files that the given modules load, with the links to
// them, and the declared names that Debian does not ship.
export function selectFirmware(root, entries, release, modules) {
  const base = '/usr/lib/firmware/';
  const files = new Map(entries.filter(({ path, type }) => path.startsWith(base) && type !== 'directory')
    .map(entry => [entry.path.slice(base.length), entry]));
  const paths = [...modules].map(module => join(realpathSync(root), 'usr/lib/modules', release, module));
  const names = new Set([...declarations(paths).values()].flatMap(found => [...found]));
  const selected = new Set();
  const missing = [];
  for (const name of names) {
    let found = [];
    const version = versioned.exec(name);
    if (files.has(name)) found = [name];
    else if (version) {
      // The driver accepts a range of versions and declares only the newest.
      const [, prefix, newest] = version;
      const available = [...files.keys()].map(file => versioned.exec(file))
        .filter(match => match?.[1] === prefix && Number(match[2]) <= Number(newest))
        .sort((a, b) => Number(b[2]) - Number(a[2]));
      found = available.slice(0, 1).map(match => match[0]);
    } else if (/[*?[]/.test(name)) found = [...files.keys()].filter(file => matchesGlob(file, name));
    if (version) {
      const prefix = version[1].replace(/-$/, '');
      if (files.has(`${prefix}.pnvm`)) found.push(`${prefix}.pnvm`);
    }
    if (!found.length) missing.push(name);
    for (const file of found) selected.add(file);
  }
  for (const [module, pattern] of undeclared) {
    if ([...modules].some(path => module.test(path))) {
      for (const file of files.keys()) if (pattern.test(file)) selected.add(file);
    }
  }
  // Debian leads some names through /etc/alternatives. Copy the file to the
  // name that the driver asks for, because an add-on only extends /usr.
  const tree = new Map(entries.map(entry => [entry.path, entry]));
  const target = path => posix.resolve(posix.dirname(path), tree.get(path).target).replace(/^\/lib\//, '/usr/lib/');
  const copies = new Map();
  for (const file of selected) {
    if (files.get(file).type !== 'symlink') continue;
    let path = target(base + file);
    if (path.startsWith(base) && files.has(path.slice(base.length))) {
      selected.add(path.slice(base.length));
      continue;
    }
    for (let hops = 0; tree.get(path)?.type === 'symlink' && hops < 8; hops++) path = target(path);
    if (tree.get(path)?.type !== 'file') throw new Error(`Firmware link without its file: ${file}`);
    copies.set(base + file, path);
  }
  return { files: [...selected].map(file => base + file).sort(), copies, missing: missing.sort() };
}
