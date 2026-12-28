// Fails when the finished image holds a file, driver or program that nobody
// gave a reason, a driver that is not where the rules put it, or a way to log
// in. Only an image for the lab may have its root console, with --lab.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreFiles, unexpectedEarlyPaths } from '../tools/build/debian-os/core-files.mjs';
import { planDrivers } from '../tools/build/debian-os/drivers.mjs';
import { measureCore } from '../tools/build/debian-os/image.mjs';
import { listInitrdPaths } from '../tools/build/debian-os/initrd.mjs';
import { rootEntries } from '../tools/build/debian-os/inventory.mjs';
import { logins } from '../tools/build/debian-os/logins.mjs';

const lab = process.argv[2] === '--lab';
const [slot, boot] = process.argv.slice(lab ? 3 : 2);
const work = mkdtempSync(join(tmpdir(), 'core-files-'));
try {
  const root = join(work, 'root');
  execFileSync('fsck.erofs', [`--extract=${root}`, '--no-preserve-owner', '--preserve-perms', '--', slot],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const entries = rootEntries(root);
  const [release] = readdirSync(join(root, 'usr/lib/modules'));
  const plan = planDrivers(root, release);
  const tree = `/usr/lib/modules/${release}/`;
  const modules = entries.filter(({ path }) => path.startsWith(`${tree}kernel/`) && /\.ko(?:\.xz)?$/.test(path))
    .map(({ path }) => path.slice(tree.length));
  let early, commandLine;
  measureCore(slot, boot, initrd => { early = listInitrdPaths(initrd); }, line => { commandLine = line; });
  const kept = coreFiles(root, entries, { lab });
  const problems = [
    ...lab ? [] : logins(root, entries, commandLine),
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
