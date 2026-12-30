import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./image-scope.sh', import.meta.url));

test('only changes that cannot reach an image skip the image build', t => {
  const repository = mkdtempSync(join(tmpdir(), 'image-scope-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  const scope = (...paths) => {
    for (const path of paths) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), `${Math.random()}`);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return execFileSync('sh', [script, 'HEAD^1'], { cwd: repository, encoding: 'utf8' }).trim();
  };
  assert.equal(scope('README.md', 'tools/build/debian-os.test.mjs'), 'image=false');
  assert.equal(scope('CONTRIBUTING.md', 'docs/releases.md', 'docs/a/map.svg', 'Release Notes.md', 'docs/Release Assets/overview.md', 'docs/café.md', '.github/pull_request_template.md'), 'image=false');
  assert.equal(scope('README.md', 'lab/lib.sh'), 'image=true');
  for (const path of ['mkosi.conf', 'mkosi.extra/usr/lib/canaveral-os/health', 'tools/build/debian-os/drivers.mjs',
    '.github/workflows/os.yaml', 'something/new', 'mkosi.extra/usr/lib/a.test.mjs', 'mkosi.extra/usr/share/notes.md', 'new.conf', 'mkosi.extra/some notes.md', 'a name with spaces']) assert.equal(scope(path), 'image=true', path);
  // An unknown base must stop the check instead of skipping the image.
  assert.notEqual(spawnSync('sh', [script, 'missing'], { cwd: repository }).status, 0);
});

test('the builder never brings packages that are newer than the snapshot', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/os.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /\n {6}image: debian@sha256:[0-9a-f]{64}\n/);
});

test('the required check fails unless the image and its programs passed or were not needed', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/os.yaml', import.meta.url), 'utf8');
  const lines = /\n {8}run: \|\n((?: {10}.*\n?)+)$/.exec(workflow)[1];
  const passes = (SOURCE, NEEDED, RUST, IMAGE) =>
    spawnSync('bash', ['-e', '-c', lines], { env: { ...process.env, SOURCE, NEEDED, RUST, IMAGE } }).status === 0;
  assert.ok(passes('success', 'true', 'success', 'success'));
  assert.ok(passes('success', 'false', 'skipped', 'skipped'));
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.ok(!passes('success', 'true', 'success', result), `image ${result}`);
    assert.ok(!passes('success', 'true', result, 'success'), `Rust ${result}`);
  }
  assert.ok(!passes('failure', '', 'skipped', 'skipped'));
  assert.ok(!passes('success', '', 'skipped', 'skipped'));
});
