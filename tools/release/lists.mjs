// What a track holds: the names of its files, its signed list, and which
// releases stay. Nothing here touches a server or a key.

export const tracks = ['dev', 'nightly', 'stable'];
/// The track that a release has to come from. A dev build comes from a build job.
export const before = { nightly: 'dev', stable: 'nightly' };
/// How many releases a track keeps, and how many days its list counts.
export const kept = 10;
export const days = { dev: 30, nightly: 30, stable: 400 };

const architectures = ['arm64', 'x86-64'];
const parts = arch => [`boot-${arch}.efi`, `loader-${arch}.efi`, `root-${arch}.raw`, `root-${arch}-verity.raw`,
  `network-${arch}.raw`, `storage-${arch}.raw`, `wifi-${arch}.raw`];
export const record = 'build.json';
/// The files of a release, without the track and the version in front.
export const files = [...architectures.flatMap(parts), record];

/// The date of a run, its number and its attempt, such as 20261228.412.1. A run
/// that starts again keeps its date, or it would look newer than what followed.
export function buildVersion(created, run, attempt) {
  const date = /^(\d{4})-(\d\d)-(\d\d)T/.exec(created);
  const version = date && `${date.slice(1).join('')}.${run}.${attempt}`;
  // The name of a partition has 36 characters: canaveral-verity_VERSION.
  if (!isVersion(version) || version.length > 19) throw new Error(`No version for run ${run}, attempt ${attempt}, of ${created}`);
  return version;
}
export const isVersion = text => /^20\d{6}\.[1-9]\d*\.[1-9]\d*$/.test(text ?? '');
export function compareVersions(a, b) {
  const [left, right] = [a, b].map(version => version.split('.').map(Number));
  return left.map((number, index) => number - right[index]).find(Boolean) ?? 0;
}

export const fileName = (track, version, file) => `canaveral-${track}_${version}.${file}`;
export function parseName(name) {
  const [, track, version, file] = /^canaveral-([a-z]+)_(\d+\.\d+\.\d+)\.(.+)$/.exec(name) ?? [];
  // Older releases on a list can have fewer or other files than new ones.
  return tracks.includes(track) && isVersion(version) && /^[a-z0-9][a-z0-9.-]*$/.test(file) ? { track, version, file } : null;
}

/// Reads a list whose signature was checked: version => file => checksum.
export function parseList(track, text) {
  const releases = new Map();
  let expires;
  for (const line of text.split('\n').filter(Boolean)) {
    const [, sha256, name] = /^([0-9a-f]{64})  (\S+)$/.exec(line) ?? [];
    const date = /^expires-(\d{4}-\d\d-\d\d)$/.exec(name ?? '')?.[1];
    if (date) { expires = date; continue; }
    const parsed = parseName(name ?? '');
    if (parsed?.track !== track) throw new Error(`Unexpected line in the list of ${track}: ${line}`);
    if (!releases.has(parsed.version)) releases.set(parsed.version, new Map());
    if (releases.get(parsed.version).has(parsed.file)) throw new Error(`Duplicate file in the list of ${track}: ${name}`);
    releases.get(parsed.version).set(parsed.file, sha256);
  }
  return { releases, expires };
}
/// An optional runtime comes as an image and its description, for one kind of machine.
export function runtimeFile(file) {
  const match = /^runtime-([a-z0-9][a-z0-9-]{0,39})-(arm64|x86-64)\.(raw|json)$/.exec(file);
  if (!match) return null;
  const [, id, arch, type] = match;
  return { id, arch, type };
}

export function checkRuntime(file, version, description) {
  const { id, arch } = runtimeFile(file);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const needs = {
    virtualization: value => typeof value === 'boolean',
    memoryMiB: value => Number.isSafeInteger(value) && value >= 0,
    diskMiB: value => Number.isSafeInteger(value) && value >= 0,
  };
  if (!object(description) || Object.keys(description).length !== 6 ||
      description.schema !== 1 || description.id !== id || description.arch !== arch ||
      description.version !== version || typeof description.title !== 'string' || !description.title.trim() ||
      !object(description.needs) || Object.entries(description.needs).some(([key, value]) =>
        !Object.hasOwn(needs, key) || !needs[key](value))) {
    throw new Error(`Invalid description for ${file} of ${version}`);
  }
}

/// A new release has the required files for both kinds of machine and any runtime pairs.
export function complete(version, found) {
  const missing = files.filter(file => !found.has(file));
  if (missing.length) throw new Error(`Release ${version} lacks ${missing.join(', ')}`);
  const extra = [...found.keys()].filter(file => !files.includes(file) && !runtimeFile(file));
  if (extra.length) throw new Error(`Release ${version} has unexpected files: ${extra.join(', ')}`);
  for (const file of found.keys()) {
    const runtime = runtimeFile(file);
    if (!runtime) continue;
    const other = runtime.type === 'raw' ? 'json' : 'raw';
    if (!found.has(file.slice(0, -runtime.type.length) + other)) throw new Error(`Release ${version} has no pair for ${file}`);
  }
}
export const versions = releases => [...releases.keys()].sort(compareVersions).reverse();

/// A version means the same files on every track, for ever. `lists` maps each
/// track to its releases.
export function checkSame(version, found, lists) {
  for (const [track, releases] of lists) {
    const was = releases.get(version);
    if (!was) continue;
    for (const [file, sha256] of was) {
      if (found.get(file) !== sha256) throw new Error(`Release ${version} is on ${track} with another ${file}`);
    }
    for (const file of found.keys()) {
      if (!was.has(file)) throw new Error(`Release ${version} is on ${track} without ${file}`);
    }
  }
}

/// The releases of a track after `version` joined it.
export function nextReleases(track, releases, version, found) {
  const next = new Map(releases);
  if (version) {
    const [newest] = versions(releases);
    // Two dev builds can overtake each other. On the other tracks an older
    // release would reach no machine, so somebody made a mistake.
    if (track !== 'dev' && newest && compareVersions(version, newest) < 0) throw new Error(`${track} already has ${newest}, which is newer than ${version}`);
    next.set(version, found);
  }
  return new Map(versions(next).slice(0, kept).map(one => [one, next.get(one)]));
}
export const listLines = (track, releases) => [...releases].flatMap(([version, found]) =>
  [...found].map(([file, sha256]) => `${sha256}  ${fileName(track, version, file)}`));

const words = { dev: 'Every change, minutes after it was merged.', nightly: 'Once a night, the newest dev build that passed the long trials.',
  stable: 'A nightly build that the owner approved.' };
const commit = ({ repository, commit: id }) => `[\`${id.slice(0, 9)}\`](https://github.com/${repository}/commit/${id})`;
/// The text of a track's page. `failed` says which build did not get here.
export function page(track, records, expires, failed) {
  return [`${words[track]} The same files move from dev to nightly to stable, so a version always means the same files.`, '',
    ...failed ? [`> [!WARNING]`, `> ${failed}`, ''] : [],
    '| Version | Canaveral OS | Canaveral | Debian packages |', '| -- | -- | -- | -- |',
    ...records.map(({ version, os, canaveral, debian }) => `| ${version} | ${commit(os)} | ${commit(canaveral)} | ${debian} |`), '',
    `This page keeps the newest ${kept} builds. A machine takes only what \`SHA256SUMS\` lists, and only while its signature counts, until ${expires}.`,
    'Each build has a `build.json` with its commits and checksums. `gh attestation verify FILE --repo canaveralorg/canaveral-os` shows where a file was built.', ''].join('\n');
}
