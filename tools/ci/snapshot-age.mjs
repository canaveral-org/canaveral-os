// Fails when the pinned Debian packages are too old, because security updates
// only reach the image when somebody moves the dates.
// Usage: node tools/ci/snapshot-age.mjs [SOURCES_FILE] [TODAY]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const maxDays = 30;
const [file = fileURLToPath(new URL('../../mkosi.sandbox/etc/apt/sources.list.d/mkosi.sources', import.meta.url)),
  today = new Date().toISOString()] = process.argv.slice(2);
const dates = [...readFileSync(file, 'utf8').matchAll(/^URIs: \S+\/(\d{4})(\d\d)(\d\d)T\d{6}Z$/gm)]
  .map(([, year, month, day]) => Date.parse(`${year}-${month}-${day}T00:00:00Z`));
const days = Math.floor((Date.parse(today) - Math.min(...dates)) / 86_400_000);
if (!dates.length || !(days <= maxDays)) {
  console.error(dates.length ? `The Debian packages of the image are ${days} days old, more than ${maxDays}. Move the dates in mkosi.sources, then build and boot the image.`
    : `No snapshot dates in ${file}`);
  process.exitCode = 1;
} else console.log(`The Debian packages of the image are ${Math.max(days, 0)} days old, of at most ${maxDays}.`);
