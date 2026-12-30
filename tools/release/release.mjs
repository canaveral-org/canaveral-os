// Puts builds on the dev, nightly and stable tracks. A build is made and signed
// once. Every step after that copies its files and signs a list.
//
//   release.mjs offer VERSION FILES CANDIDATE        name the files of a new build, and list them for dev
//   release.mjs fetch TRACK VERSION|newest FOLDER    get a release, with everything checked
//   release.mjs publish TRACK VERSION CANDIDATE [AFTER]   put it on a track, when AFTER is still the newest there
//   release.mjs renew TRACK [WHY]                    sign the list again, and say WHY a build is missing
//
// A candidate is a folder with one release and a signed list that names it, as a
// machine sees them. CANAVERAL_OS_KEYS is the folder with the public keys, LIST_KEY
// the file with the key that signs the list, and RELEASE_STORE a directory that
// takes the place of GitHub.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { before, checkRuntime, checkSame, complete, days, fileName, isVersion, listLines, nextReleases, page, parseList, record, runtimeFile, tracks, versions } from './lists.mjs';
import { directoryStore, githubStore } from './store.mjs';

const source = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const lists = ['SHA256SUMS', 'SHA256SUMS.gpg'];
// GitHub also names files whose upload did not finish.
const whole = asset => Boolean(asset) && (asset.state ?? 'uploaded') === 'uploaded';

export async function digest(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}
export const inDays = (count, now = Date.now()) => new Date(now + count * 864e5).toISOString().slice(0, 10);

const sleep = time => { if (time) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, time); };

// Looks into the image of a runtime exactly as a machine does before it uses it.
// Only root can mount it.
function inspectImage(path, { id, arch }, version, at) {
  const [program, ...first] = process.getuid() === 0 ? ['sh'] : ['sudo', '-n', 'sh'];
  execFileSync(program, [...first, source('mkosi.extra/usr/lib/canaveral-os/runtime-image'), id, version, arch, path, at],
    { stdio: ['ignore', 'inherit', 'inherit'] });
}

/// `keys` is the folder with the public keys, and `key` the file with the secret
/// one. `pause` is how long to wait before asking GitHub the same again.
export function releases({ store, keys, key, work, pause = 5000, inspect = inspectImage }) {
  function persist(times, action) {
    for (let time = 1; ; time++) {
      try { return action(); } catch (error) {
        if (time === times) throw error;
        sleep(pause * time);
      }
    }
  }
  const temporary = () => mkdtempSync(join(work, 'release-'));
  const trust = track => join(keys, 'image/usr/lib/canaveral-os/tracks', track);
  const folderOf = track => readFileSync(join(trust(track), 'folder'), 'utf8').trim();

  // Counts a list only when a machine on that track would.
  function signedFor(track, list, signature) {
    const home = temporary();
    try {
      execFileSync('gpg', ['--homedir', home, '--batch', '--quiet', '--no-default-keyring', '--keyring', resolve(trust(track), 'keys.gpg'),
        '--trust-model', 'always', '--verify', signature, list], { stdio: 'ignore' });
      return true;
    } catch { return false; } finally {
      execFileSync('gpgconf', ['--homedir', home, '--kill', 'all'], { stdio: 'ignore' });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // Another job can swap the list at this moment, so a bad answer counts only
  // when it stays.
  const read = track => persist(3, () => readOnce(track));

  // A publication that stopped halfway leaves the next list beside or instead
  // of the last one. Either is good, as long as its own signature fits.
  function readOnce(track) {
    if (!tracks.includes(track)) throw new Error(`No such track: ${track}`);
    const folder = folderOf(track);
    const there = store.files(folder);
    const none = { track, folder, there, releases: new Map() };
    if (!there) return none;
    const present = lists.flatMap(name => [name, `${name}.new`]).filter(name => whole(there.get(name)));
    // The last list only goes once the next one is there completely.
    if (!lists.some(name => present.includes(name)) && !lists.every(name => present.includes(`${name}.new`))) return none;
    const at = temporary();
    store.download(folder, present, at);
    for (const end of [['', ''], ['.new', '.new'], ['.new', '']]) {
      const [list, signature] = lists.map((name, index) => join(at, name + end[index]));
      if (existsSync(list) && existsSync(signature) && signedFor(track, list, signature)) {
        return { ...none, ...parseList(track, readFileSync(list, 'utf8')), list, signature, end };
      }
    }
    throw new Error(`Nobody who may publish for ${track} signed the list in ${folder}`);
  }

  function sign(track, folder, until, keptLines = []) {
    if (!key) throw new Error('No key to sign a list with');
    const keep = join(temporary(), 'kept');
    writeFileSync(keep, keptLines.map(line => `${line}\n`).join(''));
    execFileSync('sh', [source('tools/signing/sign-list.sh'), folder, resolve(key), until, keep], { stdio: ['ignore', 'ignore', 'inherit'] });
    const [list, signature] = lists.map(name => join(folder, name));
    // A wrong key would stop every machine of the track at its next look.
    if (!signedFor(track, list, signature)) throw new Error(`The key is not the one of the ${track} track`);
    return [list, signature];
  }

  // Puts the next list in the place of the last one. GitHub cannot do that in one
  // step. While there is no list, a machine asks again later. A list with the
  // signature of the other one would be an error, so the list goes first and
  // comes last. Goes on wherever an earlier try stopped.
  function swap(folder) {
    const [list, signature] = lists;
    const there = name => store.files(folder).has(name);
    persist(5, () => {
      if (!there(`${list}.new`)) return;
      if (there(list)) store.remove(folder, list);
      if (there(`${signature}.new`)) {
        if (there(signature)) store.remove(folder, signature);
        store.rename(folder, `${signature}.new`, signature);
      }
      store.rename(folder, `${list}.new`, list);
    });
  }

  function inspectRuntime(file, version, path) {
    const runtime = runtimeFile(file);
    if (!runtime) return;
    if (runtime.type === 'raw') {
      try { inspect(path, runtime, version, temporary()); } catch (error) {
        throw new Error(`${file} of ${version} is another runtime, or nothing here can look into it`, { cause: error });
      }
      return;
    }
    let description;
    try { description = JSON.parse(readFileSync(path, 'utf8')); } catch {
      throw new Error(`Invalid description for ${file} of ${version}`);
    }
    checkRuntime(file, version, description);
  }

  // The checksums of a candidate, from a list of the track it comes from.
  async function check(track, version, candidate) {
    const from = before[track] ?? 'dev';
    const [list, signature] = lists.map(name => resolve(candidate, name));
    if (!signedFor(from, list, signature)) throw new Error(`Nobody who may publish for ${from} signed the list of this candidate`);
    const { releases: listed, expires } = parseList(from, readFileSync(list, 'utf8'));
    if (!expires || expires < inDays(0)) throw new Error(`The list of this candidate was valid until ${expires}`);
    const found = listed.get(version);
    if (!found) throw new Error(`Release ${version} is not on the list of this candidate`);
    complete(version, found);
    for (const [file, sha256] of found) {
      const path = join(candidate, fileName(from, version, file));
      if (await digest(path) !== sha256) throw new Error(`Changed after it was signed: ${file} of ${version}`);
      inspectRuntime(file, version, path);
    }
    const written = JSON.parse(readFileSync(join(candidate, fileName(from, version, record)), 'utf8'));
    if (written.version !== version || written.files.length !== found.size - 1 ||
        new Set(written.files.map(({ name }) => name)).size !== written.files.length ||
        written.files.some(({ name, sha256 }) => name === record || found.get(name) !== sha256)) {
      throw new Error(`The record of ${version} describes other files`);
    }
    return { from, found };
  }

  async function describe(track, version, { folder, releases: listed } = read(track)) {
    const at = temporary();
    const name = fileName(track, version, record);
    store.download(folder, [name], at);
    if (await digest(join(at, name)) !== listed.get(version)?.get(record)) throw new Error(`The record of ${version} changed on ${track}`);
    return JSON.parse(readFileSync(join(at, name), 'utf8'));
  }

  // GitHub does not give the checksum of every file.
  async function contents(folder, name, { sha256 }) {
    if (sha256) return sha256;
    const at = temporary();
    store.download(folder, [name], at);
    const found = await digest(join(at, name));
    rmSync(at, { recursive: true });
    return found;
  }

  async function update(track, now, next, { version, candidate, from, failed } = {}) {
    const { folder } = now;
    const there = now.there ?? new Map();
    const wanted = new Set(lists);
    for (const [one, found] of next) {
      for (const [file, sha256] of found) {
        const name = fileName(track, one, file);
        wanted.add(name);
        if (one === version) continue;
        const asset = there.get(name);
        // Machines refuse such a file. Somebody has to find out how it changed.
        if (!whole(asset) || (asset.sha256 && asset.sha256 !== sha256)) throw new Error(`${name} is missing or changed in ${folder}`);
      }
    }
    if (!now.there) store.create(folder);
    const stage = temporary();
    const until = inDays(days[track]);
    const added = version && next.has(version) ? [...next.get(version)] : [];
    for (const [file] of added) symlinkSync(resolve(candidate, fileName(from, version, file)), join(stage, fileName(track, version, file)));
    const signed = sign(track, stage, until, listLines(track, new Map([...next].filter(([one]) => one !== version))));

    const names = parseList(track, readFileSync(signed[0], 'utf8')).releases.get(version);
    for (const [file, sha256] of added) if (names?.get(file) !== sha256) throw new Error(`Changed after it was checked: ${file} of ${version}`);

    // First the files, then the list that names them, and only then away with
    // what no list names any more.
    const missing = [];
    for (const [file, sha256] of added) {
      const name = fileName(track, version, file);
      if (!whole(there.get(name))) { missing.push(name); continue; }
      // Somebody can have this file already, so this version stays what it is.
      if (await contents(folder, name, there.get(name)) !== sha256) {
        throw new Error(`${folder} already has another ${name}. Start a new run, which gets a new version`);
      }
    }
    for (const name of missing) {
      if (there.has(name)) store.remove(folder, name);
      store.upload(folder, [join(stage, name)]);
    }
    // The last list stays until the new one is there. After a publication that
    // stopped halfway it can still have the other name.
    if (now.end?.[0] === '.new') swap(folder);
    else for (const name of lists) if (there.has(`${name}.new`)) store.remove(folder, `${name}.new`);
    for (const path of signed) copyFileSync(path, `${path}.new`);
    store.upload(folder, signed.map(path => `${path}.new`));
    swap(folder);
    for (const name of store.files(folder).keys()) if (!wanted.has(name)) store.remove(folder, name);
    const [first] = next.keys();
    const records = [];
    for (const one of next.keys()) records.push(await describe(track, one, { folder, releases: next }));
    store.describe(folder, `Canaveral OS ${track}${first ? ` ${first}` : ''}`, page(track, records, until, failed));
  }

  return {
    read,
    describe,
    async offer(version, from, candidate, about) {
      if (!isVersion(version)) throw new Error(`No version: ${version}`);
      mkdirSync(candidate, { recursive: true });
      if (readdirSync(candidate).length) throw new Error(`${candidate} is not empty`);
      const found = new Map([[record, '']]);
      const described = [];
      for (const name of readdirSync(from).sort()) {
        // Everything after this is about the copy.
        const path = join(candidate, fileName('dev', version, name));
        copyFileSync(join(from, name), path);
        const sha256 = await digest(path);
        found.set(name, sha256);
        described.push({ name, bytes: statSync(path).size, sha256 });
      }
      complete(version, found);
      for (const file of found.keys()) inspectRuntime(file, version, join(candidate, fileName('dev', version, file)));
      writeFileSync(join(candidate, fileName('dev', version, record)), `${JSON.stringify({ schema: 1, version, ...about, files: described }, null, 2)}\n`);
      // Only for the trial. The real list follows once that has passed.
      sign('dev', candidate, inDays(2));
      rmSync(join(candidate, `expires-${inDays(2)}`), { force: true });
    },
    async fetch(track, which, to) {
      const now = read(track);
      const version = which === 'newest' ? versions(now.releases)[0] : which;
      const found = now.releases.get(version);
      if (!found) throw new Error(`Release ${version ?? which} is not on ${track}`);
      mkdirSync(to, { recursive: true });
      store.download(now.folder, [...found.keys()].map(file => fileName(track, version, file)), to);
      for (const [file, sha256] of found) {
        if (await digest(join(to, fileName(track, version, file))) !== sha256) throw new Error(`${file} of ${version} is not what the list of ${track} says`);
      }
      copyFileSync(now.list, join(to, lists[0]));
      copyFileSync(now.signature, join(to, lists[1]));
      return version;
    },
    /// `after` is the release that the trial updated from.
    async publish(track, version, offered, after) {
      if (!isVersion(version)) throw new Error(`No version: ${version}`);
      // Nobody else has this copy, so what is checked is what goes out.
      const candidate = temporary();
      for (const name of readdirSync(offered)) copyFileSync(join(offered, name), join(candidate, name), constants.COPYFILE_FICLONE);
      const { from, found } = await check(track, version, candidate);
      const all = new Map(tracks.map(one => [one, read(one)]));
      checkSame(version, found, [...all].map(([one, { releases: listed }]) => [one, listed]));
      const now = all.get(track);
      const [newest] = versions(now.releases);
      if (after && newest !== version && (newest ?? 'none') !== after) {
        throw new Error(`${version} was tried as an update of ${after}, but ${track} has ${newest ?? 'none'} now. Start a new run`);
      }
      await update(track, now, nextReleases(track, now.releases, version, found), { version, candidate, from });
    },
    /// Without a new release. Machines refuse a list that is too old.
    async renew(track, failed) {
      const now = read(track);
      if (!now.releases.size) return false;
      await update(track, now, nextReleases(track, now.releases), { failed });
      return true;
    },
  };
}

/// Uses the environment of a workflow or a trial. Whoever calls this removes `work`.
export function fromEnvironment(work, env = process.env) {
  return releases({
    store: env.RELEASE_STORE ? directoryStore(env.RELEASE_STORE) : githubStore(env.GITHUB_REPOSITORY),
    keys: env.CANAVERAL_OS_KEYS ?? source('signing'), key: env.LIST_KEY, work,
  });
}

/// The date of the Debian packages, from the same file as the build.
export const debianDate = (text = readFileSync(source('mkosi.sandbox/etc/apt/sources.list.d/mkosi.sources'), 'utf8')) => {
  const [, year, month, day] = /^URIs: \S+\/(\d{4})(\d\d)(\d\d)T\d{6}Z$/m.exec(text);
  return `${year}-${month}-${day}`;
};

async function main([action, ...args], env) {
  const work = mkdtempSync(join(tmpdir(), 'releases-'));
  const usage = () => { throw new Error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(3, 7).map(line => line.slice(5)).join('\n')); };
  try {
    const release = fromEnvironment(work, env);
    if (action === 'offer' && args.length === 3) {
      const commit = name => (/^[0-9a-f]{40}$/.test(env[name] ?? '') ? env[name] : (() => { throw new Error(`${name} is not a commit`); })());
      await release.offer(...args, {
        os: { repository: 'canaveralorg/canaveral-os', commit: commit('OS_COMMIT') },
        canaveral: { repository: 'canaveralorg/canaveral', commit: commit('CORE_COMMIT') },
        debian: debianDate(), run: env.RUN_URL ?? null,
      });
    } else if (action === 'fetch' && args.length === 3) console.log(await release.fetch(...args));
    else if (action === 'publish' && (args.length === 3 || args.length === 4)) await release.publish(...args);
    else if (action === 'renew' && (args.length === 1 || args.length === 2)) {
      if (!await release.renew(...args)) console.log(`${args[0]} has no releases yet`);
    } else usage();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
}
