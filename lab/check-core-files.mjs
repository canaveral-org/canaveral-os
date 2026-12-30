// Fails when the finished image holds a file, driver or program that nobody
// gave a reason, a driver that is not where the rules put it, a way to log in,
// or private data. Only an image for the lab may have its root console and the
// name of its machine, with --lab.
// Usage: check-core-files.mjs [--lab] SLOT BOOT_FILE PACK...
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { coreFiles, unexpectedEarlyPaths } from '../tools/build/debian-os/core-files.mjs';
import { planDrivers } from '../tools/build/debian-os/drivers.mjs';
import { measureCore } from '../tools/build/debian-os/image.mjs';
import { listInitrdPaths } from '../tools/build/debian-os/initrd.mjs';
import { rootEntries } from '../tools/build/debian-os/inventory.mjs';
import { filesIn, logins } from '../tools/build/debian-os/logins.mjs';
import { privateData } from '../tools/build/debian-os/private.mjs';

const lab = process.argv[2] === '--lab';
const [slot, boot, ...packs] = process.argv.slice(lab ? 3 : 2);
if (!packs.length) throw new Error('No packs to check');
// A pack becomes part of the system, and early boot can start anything.
const named = (part, problems) => problems.map(problem => `${part}: ${problem}`);
const secrets = (entries, read) => lab ? [] : privateData(entries, read, hostname());
const bytesIn = root => path => readFileSync(join(root, path.slice(1)));
const work = mkdtempSync(join(tmpdir(), 'core-files-'));
try {
  const extract = (image, to) => {
    execFileSync('fsck.erofs', [`--extract=${to}`, '--no-preserve-owner', '--preserve-perms', '--', image],
      { stdio: ['ignore', 'ignore', 'inherit'] });
    return to;
  };
  const root = extract(slot, join(work, 'root'));
  const entries = rootEntries(root);
  const [release] = readdirSync(join(root, 'usr/lib/modules'));
  const plan = planDrivers(root, release);
  const tree = `/usr/lib/modules/${release}/`;
  const modules = entries.filter(({ path }) => path.startsWith(`${tree}kernel/`) && /\.ko(?:\.xz)?$/.test(path))
    .map(({ path }) => path.slice(tree.length));
  let early, commandLine;
  const earlyFiles = new Map();
  measureCore(slot, boot, initrd => {
    early = listInitrdPaths(initrd, file => earlyFiles.set(`/${file.path}`, { ...file, path: `/${file.path}` }));
  }, line => { commandLine = line; });
  const kept = coreFiles(root, entries, { lab });
  const problems = [
    ...lab ? [] : logins(entries, filesIn(root), commandLine),
    ...secrets(entries, bytesIn(root)),
    ...named('early boot', logins([...earlyFiles.values()], path => earlyFiles.get(path).data.toString())),
    ...named('early boot', secrets([...earlyFiles.values()], path => earlyFiles.get(path).data)),
    ...packs.flatMap(pack => {
      const files = extract(pack, join(work, basename(pack)));
      const inside = rootEntries(files);
      return named(basename(pack), [...logins(inside, filesIn(files)), ...secrets(inside, bytesIn(files))]);
    }),
    ...entries.filter(({ path, type }) => type !== 'directory' && !kept.has(path)).map(({ path }) => `No reason to ship: ${path}`),
    ...modules.filter(module => !plan.core.has(module)).map(module => `Not a core driver: ${module}`),
    ...[...plan.core].filter(module => !modules.includes(module)).map(module => `Missing core driver: ${module}`),
    ...[...plan.boot].filter(module => !early.includes(`${tree.slice(1)}${module}`)).map(module => `Missing driver in early boot: ${module}`),
    ...unexpectedEarlyPaths(root, entries, release, plan.boot, early).map(path => `No reason to ship in early boot: ${path}`),
  ];
  if (problems.length) throw new Error(`${problems.slice(0, 50).join('\n')}\n${problems.length} problems`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
