import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { driverPacks } from '../tools/build/debian-os/drivers.mjs';
import { measureCore } from '../tools/build/debian-os/image.mjs';

// Bytes of the system partition and the boot file, and of each driver pack.
// Growth fails the build. Raise a limit together with the reason for it.
const limits = {
  arm64: { plain: 84_000_000, daemon: 104_000_000, network: 20_000_000, storage: 13_500_000, wifi: 95_000_000, setup: 3_000_000 },
  'x86-64': { plain: 60_500_000, daemon: 87_500_000, network: 20_000_000, storage: 16_500_000, wifi: 95_000_000, setup: 3_000_000 },
};
const [variant, target, slot, boot, ...packs] = process.argv.slice(2);
try {
  if (!['plain', 'daemon'].includes(variant)) throw new Error('Expected a plain or daemon build');
  const { architecture, coreBytes } = measureCore(slot, boot);
  if (architecture !== (target === 'x86-64' ? 'amd64' : target)) {
    throw new Error(`Boot image architecture does not match ${target}`);
  }
  const sizes = [['Core', variant, coreBytes], ...packs.map(path => {
    const name = /^canaveral-([a-z]+)_/.exec(basename(path))?.[1];
    return [`Driver pack ${name}`, name, statSync(path).size];
  })];
  for (const [label, key, bytes] of sizes) console.log(`${label}: ${bytes} of ${limits[target][key]} bytes`);
  const problems = sizes.filter(([, key, bytes]) => !(bytes <= limits[target][key]))
    .map(([label, key, bytes]) => `${target} ${variant}: ${label} is ${bytes} bytes, above its ${limits[target][key]}-byte limit`);
  for (const name of driverPacks) if (!sizes.some(([, key]) => key === name)) problems.push(`Missing driver pack: ${name}`);
  if (problems.length) throw new Error(problems.join('\n'));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
