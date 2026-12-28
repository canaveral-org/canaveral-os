// Prints the license texts of the libraries in a Rust program of this
// repository. They ask for that wherever the program goes.
//
//   node rust-licenses.mjs PROGRAM_DIRECTORY TARGET
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [directory, target] = process.argv.slice(2);
if (!target) throw new Error('Usage: rust-licenses.mjs PROGRAM_DIRECTORY TARGET');
const { packages, resolve } = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', target],
  { cwd: directory, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] }));
const known = new Map(packages.map(entry => [entry.id, entry]));
const nodes = new Map(resolve.nodes.map(node => [node.id, node]));

// What only runs while the program is built does not go anywhere.
const used = new Set();
(function follow(id) {
  if (used.has(id) || known.get(id).targets.some(({ kind }) => kind.includes('proc-macro'))) return;
  used.add(id);
  for (const { pkg, dep_kinds: kinds } of nodes.get(id).deps) if (kinds.some(({ kind }) => kind === null)) follow(pkg);
})(resolve.root);
used.delete(resolve.root);

const texts = new Map();
for (const { name, version, manifest_path: manifest } of [...used].map(id => known.get(id)).sort((a, b) => a.name.localeCompare(b.name))) {
  const folder = dirname(manifest);
  const files = readdirSync(folder).filter(file => /^(?:licen[cs]e|copying|notice|unlicense)/i.test(file)).sort();
  if (!files.length) throw new Error(`No license text for ${name} ${version}`);
  for (const file of files) {
    const text = readFileSync(join(folder, file), 'utf8').trim();
    texts.set(text, [...texts.get(text) ?? [], `${name} ${version}`]);
  }
}
const { license } = known.get(resolve.root);
process.stdout.write(`This program is part of Canaveral OS (${license}). It contains these libraries.\n`);
for (const [text, names] of texts) process.stdout.write(`\n${'-'.repeat(78)}\n${names.join(', ')}\n\n${text}\n`);
