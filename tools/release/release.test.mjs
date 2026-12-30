import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { buildVersion, compareVersions, fileName, files, nextReleases, parseList, parseName, record, versions } from './lists.mjs';
import { nightlyChoice, reachesDaemon, unprotected } from './plan.mjs';
import { inDays, releases } from './release.mjs';
import { directoryStore, githubStore } from './store.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const about = { os: { repository: 'canaveralorg/canaveral-os', commit: 'a'.repeat(40) },
  canaveral: { repository: 'canaveralorg/canaveral', commit: 'b'.repeat(40) }, debian: '2026-12-27', run: null };

// Stand-in for gpg: a signature is the name of the key with the checksum of the
// list, and a keyring is the names of its keys. The trial uses the real one.
const gpg = `#!/bin/sh
case "$*" in
  *--import*) for last; do :; done; cp "$last" "$GNUPGHOME/key" ;;
  *--detach-sign*) echo "$(cat "$GNUPGHOME/key") $(sha256sum SHA256SUMS | cut -d ' ' -f 1)" > SHA256SUMS.gpg ;;
  *--verify*)
    while [ $# -gt 2 ]; do [ "$1" != --keyring ] || ring=$2; shift; done
    read -r who what < "$1"
    grep -qx "$who" "$ring" && [ "$what" = "$(sha256sum "$2" | cut -d ' ' -f 1)" ] ;;
esac
`;

// Answers the calls to gh from a directory, like GitHub does.
function fakeGithub(root, calls) {
  const ids = new Map();
  let last = 0;
  const id = path => { if (!ids.has(path)) ids.set(path, String(++last)); return ids.get(path); };
  const at = wanted => [...ids].find(([, number]) => number === wanted)[0];
  return (...args) => {
    calls.push(args.join(' '));
    const value = name => args[args.indexOf(name) + 1];
    const [kind, action, folder] = args;
    if (kind === 'release') {
      if (action === 'create') mkdirSync(join(root, folder));
      if (action === 'download') {
        const to = join(value('--dir'), value('--pattern'));
        assert.equal(existsSync(to), false, `gh refuses to replace ${to}`);
        copyFileSync(join(root, folder, value('--pattern')), to);
      }
      if (action === 'upload') for (const path of args.slice(3, args.indexOf('--repo'))) {
        const to = join(root, folder, basename(path));
        assert.equal(existsSync(to), false, `GitHub already has ${to}`);
        copyFileSync(path, to);
      }
      return '';
    }
    const url = args.find(arg => arg.startsWith('repos/'));
    if (/\/releases\?/.test(url)) return readdirSync(root).filter(name => !name.endsWith('.md')).map(name => `${id(name)}\t${name}\tfalse\n`).join('');
    const assets = /\/releases\/(\d+)\/assets\?/.exec(url)?.[1];
    if (assets) return readdirSync(join(root, at(assets))).map(name => {
      const path = join(at(assets), name), data = readFileSync(join(root, path));
      return `${id(path)}\t${name}\tuploaded\t${data.length}\tsha256:${sha(data)}\n`;
    }).join('');
    const asset = /\/releases\/assets\/(\d+)$/.exec(url)?.[1];
    if (asset) {
      const path = at(asset);
      if (value('--method') === 'DELETE') rmSync(join(root, path));
      else renameSync(join(root, path), join(root, path, '..', value('-f').slice('name='.length)));
      ids.delete(path);
      return '';
    }
    const release = /\/releases\/(\d+)$/.exec(url)[1];
    writeFileSync(join(root, `${at(release)}.md`), args.find(arg => arg.startsWith('body=')).slice(5));
    return '';
  };
}

function workshop(t, kind) {
  const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin/gpg'), gpg, { mode: 0o755 });
  writeFileSync(join(dir, 'bin/gpgconf'), '#!/bin/sh\n', { mode: 0o755 });
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  for (const [track, key] of [['dev', 'dev'], ['nightly', 'dev'], ['stable', 'stable']]) {
    const trust = join(dir, 'keys/image/usr/lib/canaveral-os/tracks', track);
    mkdirSync(trust, { recursive: true });
    writeFileSync(join(trust, 'folder'), `${track}-1\n`);
    writeFileSync(join(trust, 'keys.gpg'), `${key}\nspare\n`);
  }
  for (const key of ['dev', 'stable', 'other']) writeFileSync(join(dir, `${key}.key`), `${key}\n`);
  const root = join(dir, 'server'), work = join(dir, 'work'), calls = [];
  mkdirSync(root); mkdirSync(work);
  const store = kind === 'github' ? githubStore('canaveralorg/canaveral-os', fakeGithub(root, calls)) : directoryStore(root);
  const as = (key, over = store, look) => releases({ store: over, keys: join(dir, 'keys'), key: key && join(dir, `${key}.key`), work, pause: 0,
    // The image of a runtime needs a kernel that can mount it, so here it is a text.
    inspect: look ?? ((path, { id, arch }, of) => assert.equal(readFileSync(path, 'utf8'), `${id} ${of} ${arch}`)) });
  // A build with its own content in each file.
  const candidate = async (version, content = version, extra = {}) => {
    const parts = mkdtempSync(join(work, 'parts-')), to = mkdtempSync(join(work, 'candidate-'));
    for (const file of files) if (file !== record) writeFileSync(join(parts, file), `${file} ${content}`);
    for (const [file, contents] of Object.entries(extra)) writeFileSync(join(parts, file), contents);
    await as('dev').offer(version, parts, to, about);
    return to;
  };
  const fetched = async (track, version = 'newest') => {
    const to = mkdtempSync(join(work, 'fetched-'));
    await as().fetch(track, version, to);
    return to;
  };
  const listed = track => versions(as().read(track).releases);
  const names = track => readdirSync(join(root, `${track}-1`)).sort();
  return { dir, root, store, calls, as, candidate, fetched, listed, names };
}
const both = (name, body) => { for (const kind of ['directory', 'github']) test(`${name} (${kind})`, t => body(workshop(t, kind))); };

test('a version is the date, the number and the attempt of a run', () => {
  assert.equal(buildVersion('2026-12-28T23:59:59Z', '412', '2'), '20261228.412.2');
  for (const wrong of [['yesterday', '1', '1'], ['2026-12-28T00:00:00Z', '0', '1'], ['2026-12-28T00:00:00Z', '1', ''], ['2026-12-28T00:00:00Z', '123456789', '1']]) {
    assert.throws(() => buildVersion(...wrong));
  }
  assert.deepEqual(['20261228.9.1', '20261228.10.1', '20261228.9.2', '20261227.99.1'].sort(compareVersions),
    ['20261227.99.1', '20261228.9.1', '20261228.9.2', '20261228.10.1']);
});

test('the name of a file is what the updater of a machine looks for', () => {
  const transfer = name => readFileSync(new URL(`../../mkosi.extra/usr/lib/canaveral-os/transfers/${name}.transfer`, import.meta.url), 'utf8');
  for (const [name, kind] of [['10-root', 'root'], ['11-root-verity', 'root'], ['15-driver-network', 'network'], ['15-driver-storage', 'storage'], ['15-driver-wifi', 'wifi'], ['20-boot', 'boot']]) {
    const pattern = /\[Source\][^[]*?MatchPattern=(\S+)/.exec(transfer(name))[1];
    const file = pattern.replace('{track}', 'dev').replace('@v', '20261228.1.1').replace('{form}', 'boot').replace('%a', 'arm64');
    assert.ok(files.includes(parseName(file)?.file), `${file} for ${kind}`);
  }
});

both('the same files go from dev to nightly to stable, and only the lists differ', async ({ root, as, candidate, fetched, listed, names }) => {
  const version = '20261228.1.1';
  await as('dev').publish('dev', version, await candidate(version));
  await as('dev').publish('nightly', version, await fetched('dev'));
  await as('stable').publish('stable', version, await fetched('nightly'));
  for (const track of ['dev', 'nightly', 'stable']) {
    assert.deepEqual(listed(track), [version]);
    assert.deepEqual(names(track), [...files.map(file => fileName(track, version, file)), 'SHA256SUMS', 'SHA256SUMS.gpg'].sort());
    for (const file of files) {
      assert.equal(readFileSync(join(root, `${track}-1`, fileName(track, version, file)), 'utf8'),
        readFileSync(join(root, 'dev-1', fileName('dev', version, file)), 'utf8'));
    }
    const text = readFileSync(join(root, `${track}-1.md`), 'utf8');
    assert.match(text, /\| 20261228\.1\.1 \| \[`aaaaaaaaa`\].* \| \[`bbbbbbbbb`\].* \| 2026-12-27 \|/);
  }
  assert.equal(parseList('dev', readFileSync(join(root, 'dev-1/SHA256SUMS'), 'utf8')).expires, inDays(30));
  assert.equal(parseList('stable', readFileSync(join(root, 'stable-1/SHA256SUMS'), 'utf8')).expires, inDays(400));
});

both('a track keeps its ten newest builds, also when an older one arrives late', async ({ as, candidate, fetched, listed, names }) => {
  const all = Array.from({ length: 12 }, (_, index) => `20261228.${index + 1}.1`);
  for (const version of [...all.slice(0, 9), all[11], all[10], all[9]]) await as('dev').publish('dev', version, await candidate(version));
  assert.deepEqual(listed('dev'), all.slice(2).reverse());
  assert.equal(names('dev').length, 10 * files.length + 2);
  await as('dev').publish('dev', all[0], await candidate(all[0]));
  assert.deepEqual(listed('dev'), all.slice(2).reverse());
  assert.equal(names('dev').length, 10 * files.length + 2);
  await as('dev').publish('nightly', all[11], await fetched('dev'));
  await assert.rejects(as('dev').publish('nightly', all[10], await fetched('dev', all[10])), /newer/);
});

both('a version never gets other contents, on any track', async ({ as, candidate, fetched, listed }) => {
  const version = '20261228.1.1';
  await as('dev').publish('dev', version, await candidate(version));
  await as('dev').publish('nightly', version, await fetched('dev'));
  // Gone from dev, but not from nightly.
  for (let run = 2; run <= 11; run++) await as('dev').publish('dev', `20261228.${run}.1`, await candidate(`20261228.${run}.1`));
  assert.equal(listed('dev').includes(version), false);
  await assert.rejects(as('dev').publish('dev', version, await candidate(version, 'something else')), /is on nightly with another/);
  await assert.rejects(as('dev').publish('dev', '20261228.11.1', await candidate('20261228.11.1', 'something else')), /is on dev with another/);
  // The same files again are fine, for a job that runs a second time.
  await as('dev').publish('nightly', version, await fetched('nightly').then(async folder => {
    const again = await candidate(version);
    assert.ok(existsSync(folder));
    return again;
  }));
});

both('nothing gets on a track that its key did not sign, or that changed since', async ({ dir, as, candidate, fetched, listed }) => {
  const version = '20261228.1.1';
  await assert.rejects(as('other').publish('dev', version, await candidate(version)), /not the one of the dev track/);
  await assert.rejects(as().publish('dev', version, await candidate(version)), /No key/);
  assert.deepEqual(listed('dev'), []);
  const changed = await candidate(version);
  writeFileSync(join(changed, fileName('dev', version, 'root-arm64.raw')), 'changed');
  await assert.rejects(as('dev').publish('dev', version, changed), /Changed after it was signed/);
  const forged = await candidate(version);
  writeFileSync(join(forged, 'SHA256SUMS.gpg'), `other ${sha(readFileSync(join(forged, 'SHA256SUMS')))}\n`);
  await assert.rejects(as('dev').publish('dev', version, forged), /Nobody who may publish for dev/);
  await assert.rejects(as('dev').publish('dev', '20261228.2.1', await candidate(version)), /not on the list/);
  await as('dev').publish('dev', version, await candidate(version));
  // The key of dev opens nothing on stable, and stable takes nothing from dev.
  await as('dev').publish('nightly', version, await fetched('dev'));
  await assert.rejects(as('dev').publish('stable', version, await fetched('nightly')), /not the one of the stable track/);
  await assert.rejects(as('stable').publish('stable', version, await fetched('dev')), /Unexpected line/);
  assert.deepEqual(listed('stable'), []);
  assert.ok(existsSync(join(dir, 'server/nightly-1/SHA256SUMS')));
});

both('a changed file of an earlier build stops the next publication', async ({ root, as, candidate, listed }) => {
  await as('dev').publish('dev', '20261228.1.1', await candidate('20261228.1.1'));
  rmSync(join(root, 'dev-1', fileName('dev', '20261228.1.1', 'root-arm64.raw')));
  await assert.rejects(as('dev').publish('dev', '20261228.2.1', await candidate('20261228.2.1')), /missing or changed/);
  assert.deepEqual(listed('dev'), ['20261228.1.1']);
});

both('a publication that stops at any moment leaves a good list, and the next one repairs it', async shop => {
  const [first, second] = ['20261228.1.1', '20261228.2.1'];
  const changes = ['create', 'upload', 'rename', 'remove', 'describe'];
  const candidates = [await shop.candidate(first), await shop.candidate(second)];
  let stops = 0;
  for (let stop = 0; ; stop++) {
    rmSync(shop.root, { recursive: true });
    mkdirSync(shop.root);
    // Ends the publication before its change number `stop`. An upload also ends in the middle.
    let left = Infinity;
    const failing = { ...shop.store };
    for (const name of changes) failing[name] = (folder, ...args) => {
      if (left-- > 0) return shop.store[name](folder, ...args);
      if (name === 'upload' && args[0].length > 1) shop.store.upload(folder, args[0].slice(0, 1));
      throw new Error('stopped');
    };
    const fresh = shop.calls.length ? githubStore('canaveralorg/canaveral-os', fakeGithub(shop.root, [])) : shop.store;
    Object.assign(shop.store, fresh);
    await shop.as('dev', failing).publish('dev', first, candidates[0]);
    left = stop;
    const done = await shop.as('dev', failing).publish('dev', second, candidates[1]).then(() => true, error => {
      assert.equal(error.message, 'stopped');
      return false;
    });
    if (done) break;
    stops++;
    const seen = shop.listed('dev');
    assert.ok(seen.includes(first), `stopped at ${stop}: ${seen}`);
    // The one that stopped is tried again, or only the list is renewed.
    left = Infinity;
    if (stop % 2) await shop.as('dev').publish('dev', second, candidates[1]);
    else await shop.as('dev').renew('dev');
    assert.ok(shop.listed('dev').includes(first));
    assert.equal(shop.names('dev').length, shop.listed('dev').length * files.length + 2, `stopped at ${stop}`);
  }
  assert.ok(stops > files.length, `${stops}`);
});

both('the first publication can stop at any moment too', async shop => {
  const version = '20261228.1.1', candidate = await shop.candidate(version);
  for (let stop = 0; stop < files.length + 6; stop++) {
    rmSync(shop.root, { recursive: true });
    mkdirSync(shop.root);
    if (shop.calls.length) Object.assign(shop.store, githubStore('canaveralorg/canaveral-os', fakeGithub(shop.root, [])));
    let left = stop;
    const failing = { ...shop.store };
    for (const name of ['create', 'upload', 'rename', 'remove', 'describe']) failing[name] = (folder, ...args) => {
      if (left-- > 0) return shop.store[name](folder, ...args);
      if (name === 'upload' && args[0].length > 1) shop.store.upload(folder, args[0].slice(0, 1));
      throw new Error('stopped');
    };
    await shop.as('dev', failing).publish('dev', version, candidate).catch(() => {});
    await shop.as('dev').publish('dev', version, candidate);
    assert.deepEqual(shop.listed('dev'), [version]);
    assert.equal(shop.names('dev').length, files.length + 2);
  }
});

// The directory gives no checksums, as GitHub does for some files.
both('a second run of one job cannot replace a file that somebody can have', async ({ root, store, as, candidate, listed }) => {
  const version = '20261228.1.1', name = fileName('dev', version, 'root-arm64.raw');
  const first = await candidate(version);
  store.create('dev-1');
  store.upload('dev-1', [join(first, name)]);
  await assert.rejects(as('dev').publish('dev', version, await candidate(version, 'something else')), /already has another/);
  assert.equal(readFileSync(join(root, 'dev-1', name), 'utf8'), readFileSync(join(first, name), 'utf8'));
  await as('dev').publish('dev', version, first);
  assert.deepEqual(listed('dev'), [version]);
});

both('nightly takes a build only when its trial updated from what is there', async ({ as, candidate, fetched, listed }) => {
  const [first, second] = ['20261228.1.1', '20261228.2.1'];
  await as('dev').publish('dev', first, await candidate(first));
  await as('dev').publish('nightly', first, await fetched('dev'), 'none');
  // The same job can run again.
  await as('dev').publish('nightly', first, await fetched('dev'), 'none');
  await as('dev').publish('dev', second, await candidate(second));
  for (const after of ['none', '20261227.9.1']) {
    await assert.rejects(as('dev').publish('nightly', second, await fetched('dev'), after), /has 20261228\.1\.1 now/);
  }
  assert.deepEqual(listed('nightly'), [first]);
  await as('dev').publish('nightly', second, await fetched('dev'), first);
  assert.deepEqual(listed('nightly'), [second, first]);
});

both('machines see the last list, no list or the next one, and never a mix', async shop => {
  const [first, second] = ['20261228.1.1', '20261228.2.1'];
  await shop.as('dev').publish('dev', first, await shop.candidate(first));
  const seen = [], watched = { ...shop.store };
  const look = () => {
    const at = name => join(shop.root, 'dev-1', name);
    if (!existsSync(at('SHA256SUMS'))) return 'none';
    const [, signed] = readFileSync(at('SHA256SUMS.gpg'), 'utf8').trim().split(' ');
    const list = readFileSync(at('SHA256SUMS'), 'utf8');
    return signed === sha(list) ? versions(parseList('dev', list).releases)[0] : 'mix';
  };
  // Every change also fails once, after GitHub made it.
  const failed = new Set();
  for (const name of ['rename', 'remove']) watched[name] = (folder, ...args) => {
    shop.store[name](folder, ...args);
    seen.push(look());
    if (!args[0].startsWith('SHA256SUMS') || failed.has(`${name} ${args}`)) return;
    failed.add(`${name} ${args}`);
    throw new Error('no answer');
  };
  await shop.as('dev', watched).publish('dev', second, await shop.candidate(second));
  assert.equal(failed.size, 4);
  assert.deepEqual([...new Set(seen)], ['none', second]);
  assert.deepEqual(shop.listed('dev'), [second, first]);
});

both('a list is renewed without a new build, and says why there is none', async ({ root, as, candidate, listed }) => {
  assert.equal(await as('dev').renew('nightly', 'It failed.'), false);
  assert.equal(existsSync(join(root, 'nightly-1')), false);
  await as('dev').publish('dev', '20261228.1.1', await candidate('20261228.1.1'));
  assert.equal(await as('dev').renew('dev', 'Build 20261229.2.1 did not pass.'), true);
  assert.deepEqual(listed('dev'), ['20261228.1.1']);
  assert.match(readFileSync(join(root, 'dev-1.md'), 'utf8'), /> Build 20261229\.2\.1 did not pass\./);
  await as('dev').renew('dev');
  assert.doesNotMatch(readFileSync(join(root, 'dev-1.md'), 'utf8'), /WARNING/);
});

test('a build needs every file for both kinds of machine, and no other', async t => {
  const { dir, as } = workshop(t, 'directory');
  const parts = join(dir, 'parts');
  mkdirSync(parts);
  for (const file of files.filter(file => file !== record && !file.includes('arm64'))) writeFileSync(join(parts, file), file);
  await assert.rejects(as('dev').offer('20261228.1.1', parts, join(dir, 'one'), about), /lacks boot-arm64\.efi/);
  for (const file of files.filter(file => file !== record)) writeFileSync(join(parts, file), file);
  writeFileSync(join(parts, 'boot.key'), 'secret');
  await assert.rejects(as('dev').offer('20261228.1.1', parts, join(dir, 'two'), about), /unexpected files: boot\.key/);
});

test('only what can reach a machine starts a build', () => {
  for (const path of ['README.md', 'docs/api-reference.md', '.github/workflows/main.yaml', 'src/sdk/rust/src/lib.rs', 'src/apps/console/src/main.rs',
    'tools/ci/coverage.yaml', 'src/apps/daemon/README.md', 'LICENSE']) assert.equal(reachesDaemon([path]), false, path);
  for (const path of ['Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml', 'src/apps/daemon/src/main.rs', 'src/core/api/openapi.json', 'src/apps/cli/src/main.rs', 'something/new']) {
    assert.equal(reachesDaemon(['README.md', path]), true, path);
  }
  assert.equal(reachesDaemon([]), false);
});

test('nightly takes the newest dev build, unless it has that one', () => {
  assert.deepEqual(nightlyChoice(['20261229.3.1', '20261229.2.1'], ['20261228.1.1']), { version: '20261229.3.1', from: '20261228.1.1', track: 'nightly', after: '20261228.1.1' });
  // The first one updates from an earlier dev build, or waits until there is one.
  assert.deepEqual(nightlyChoice(['20261229.3.1', '20261229.2.1'], []), { version: '20261229.3.1', from: '20261229.2.1', track: 'dev', after: 'none' });
  for (const [dev, nightly] of [[[], []], [['20261229.3.1'], []], [['20261229.3.1'], ['20261229.3.1']], [['20261228.1.1'], ['20261229.3.1']]]) {
    assert.equal(nightlyChoice(dev, nightly), null);
  }
  assert.equal(nextReleases('nightly', new Map(), null).size, 0);
});

test('keys that are open to another branch than main, or a stable one without approval, stop everything', () => {
  const main = [{ name: 'main', type: 'branch' }];
  const limited = { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
  const by = (...types) => [{ type: 'branch_policy' }, { type: 'required_reviewers', reviewers: types.map(type => ({ type })) }];
  const reviewed = { ...limited, can_admins_bypass: false, protection_rules: by('User') };
  assert.equal(unprotected('os-dev', limited, main), null);
  assert.equal(unprotected('os-stable', reviewed, main), null);
  assert.match(unprotected('os-dev', null, []), /does not exist/);
  for (const [environment, branches] of [[{ deployment_branch_policy: null }, []], [limited, []], [limited, [...main, { name: 'feat/*', type: 'branch' }]],
    [limited, [{ name: '*', type: 'branch' }]], [limited, [{ name: 'main', type: 'tag' }]]]) {
    assert.match(unprotected('os-dev', environment, branches), /not limited to the branch main/);
  }
  assert.match(unprotected('os-stable', limited, main), /without an approval/);
  for (const change of [{ protection_rules: by() }, { can_admins_bypass: true }, { can_admins_bypass: undefined }]) {
    assert.match(unprotected('os-stable', { ...reviewed, ...change }, main), /without an approval/);
  }
  for (const types of [['User', 'User'], ['Team']]) {
    assert.match(unprotected('os-stable', { ...reviewed, protection_rules: by(...types) }, main), /More people than the owner/);
  }
});

const runtimeDescription = (id, version, arch) => ({ schema: 1, id, title: 'Marker', version, arch,
  needs: { virtualization: false, memoryMiB: 0, diskMiB: 1 } });

both('runtime pairs for one or both kinds of machine move byte for byte', async ({ as, candidate, fetched }) => {
  const version = '20261228.11.1';
  const extra = {};
  for (const [id, arch] of [['mark-1', 'x86-64'], ['second', 'arm64'], ['second', 'x86-64']]) {
    extra[`runtime-${id}-${arch}.raw`] = `${id} ${version} ${arch}`;
    extra[`runtime-${id}-${arch}.json`] = JSON.stringify(runtimeDescription(id, version, arch));
  }
  const offered = await candidate(version, version, extra);
  await as('dev').publish('dev', version, offered);
  await as('dev').publish('nightly', version, await fetched('dev'));
  await as('stable').publish('stable', version, await fetched('nightly'));
  const stable = await fetched('stable');
  for (const [file, content] of Object.entries(extra)) assert.equal(readFileSync(join(stable, fileName('stable', version, file)), 'utf8'), content);
});

test('a runtime has a complete pair and a description for its own release and architecture', async t => {
  const { candidate } = workshop(t, 'directory');
  const id = 'mark-1', version = '20261228.11.1', arch = 'arm64';
  const raw = `runtime-${id}-${arch}.raw`, json = `runtime-${id}-${arch}.json`;
  const describe = runtimeDescription(id, version, arch);
  await assert.rejects(candidate(version, version, { [raw]: 'marker' }), /no pair/);
  await assert.rejects(candidate(version, version, { [json]: JSON.stringify(describe) }), /no pair/);
  for (const bad of ['Bad', '-bad', 'b.d', 'b'.repeat(41)]) {
    await assert.rejects(candidate(version, version, { [`runtime-${bad}-arm64.raw`]: 'marker', [`runtime-${bad}-arm64.json`]: '{}' }), /unexpected files/);
  }
  for (const wrong of [{ id: 'other' }, { schema: 2 }, { arch: 'x86-64' }, { version: '20261228.11.2' },
    { title: '' }, { needs: { unknown: true } }, { needs: { memoryMiB: -1 } }, { extra: 'unexpected' }]) {
    await assert.rejects(candidate(version, version, { [raw]: 'marker', [json]: JSON.stringify({ ...describe, ...wrong }) }), /Invalid description/);
  }
});

test('a version already published cannot gain a new runtime', async t => {
  const { as, candidate } = workshop(t, 'directory');
  const version = '20261228.11.1';
  await as('dev').publish('dev', version, await candidate(version));
  await assert.rejects(as('dev').publish('dev', version, await candidate(version, version,
    { 'runtime-marker-arm64.raw': `marker ${version} arm64`, 'runtime-marker-arm64.json': JSON.stringify(runtimeDescription('marker', version, 'arm64')) })),
  /another build\.json|without runtime-marker/);
});

both('an image that is another runtime than its name says is never signed', async ({ as, candidate, fetched, listed }) => {
  const version = '20261228.11.1';
  const files = (image, id = 'marker') => ({ [`runtime-${id}-arm64.raw`]: image, [`runtime-${id}-arm64.json`]: JSON.stringify(runtimeDescription(id, version, 'arm64')) });
  for (const image of ['second 20261228.11.1 arm64', 'marker 20261228.11.2 arm64', 'marker 20261228.11.1 x86-64']) {
    await assert.rejects(candidate(version, version, files(image)), /is another runtime/);
  }
  // Each track looks again, also when the one before did not.
  const offered = await candidate(version, version, files(`marker ${version} arm64`));
  await assert.rejects(as('dev', undefined, () => { throw new Error('no'); }).publish('dev', version, offered), /is another runtime/);
  assert.deepEqual(listed('dev'), []);
  await as('dev').publish('dev', version, offered);
  await assert.rejects(as('dev', undefined, () => { throw new Error('no'); }).publish('nightly', version, await fetched('dev')), /is another runtime/);
  assert.deepEqual(listed('nightly'), []);
});

both('what is checked is what goes out, also when the candidate changes meanwhile', async ({ as, candidate, fetched }) => {
  const version = '20261228.11.1', raw = 'runtime-marker-arm64.raw';
  const offered = await candidate(version, version, { [raw]: `marker ${version} arm64`,
    'runtime-marker-arm64.json': JSON.stringify(runtimeDescription('marker', version, 'arm64')) });
  const swap = () => writeFileSync(join(offered, fileName('dev', version, raw)), 'something else');
  await as('dev', undefined, swap).publish('dev', version, offered);
  assert.equal(readFileSync(join(await fetched('dev'), fileName('dev', version, raw)), 'utf8'), `marker ${version} arm64`);
});
