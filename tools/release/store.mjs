// Where the folders of the tracks are: GitHub Releases, or a directory for the
// trials. Each folder is one standing release with files that come and go.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/// `files` gives name => { sha256 } for what is there completely, or null when
/// there is no such folder.
export const directoryStore = root => ({
  files(folder) {
    const at = join(root, folder);
    return existsSync(at) ? new Map(readdirSync(at).map(name => [name, { bytes: statSync(join(at, name)).size }])) : null;
  },
  create(folder) { mkdirSync(join(root, folder), { recursive: true }); },
  download(folder, names, to) { for (const name of names) copyFileSync(join(root, folder, name), join(to, name)); },
  upload(folder, paths) { for (const path of paths) copyFileSync(path, join(root, folder, basename(path))); },
  rename(folder, from, to) { renameSync(join(root, folder, from), join(root, folder, to)); },
  remove(folder, name) { rmSync(join(root, folder, name)); },
  describe(folder, title, text) { writeFileSync(join(root, `${folder}.md`), `# ${title}\n\n${text}`); },
});

export function githubStore(repository, run = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 })) {
  const api = (...args) => run('api', ...args);
  const seen = new Map();
  function look(folder) {
    if (seen.has(folder)) return seen.get(folder);
    // Not releases/tags/NAME: an error there does not tell a missing release from a bad answer.
    const release = api('--paginate', `repos/${repository}/releases?per_page=100`, '--jq', '.[] | [.id, .tag_name, .draft] | @tsv')
      .split('\n').map(line => line.split('\t')).find(([, tag, draft]) => tag === folder && draft === 'false');
    if (!release) return null;
    const [id] = release;
    const assets = api('--paginate', `repos/${repository}/releases/${id}/assets?per_page=100`, '--jq', '.[] | [.id, .name, .state, .size, .digest] | @tsv')
      .split('\n').filter(Boolean).map(line => line.split('\t'));
    const found = { id, assets: new Map(assets.map(([asset, name, state, size, digest]) =>
      [name, { asset, state, bytes: Number(size), sha256: /^sha256:([0-9a-f]{64})$/.exec(digest ?? '')?.[1] }])) };
    seen.set(folder, found);
    return found;
  }
  const change = (folder, name) => {
    const { asset } = look(folder).assets.get(name);
    seen.delete(folder);
    return `repos/${repository}/releases/assets/${asset}`;
  };
  return {
    // Always asks again, because another job can have changed the folder.
    files(folder) { seen.delete(folder); return look(folder)?.assets ?? null; },
    create(folder) {
      seen.delete(folder);
      run('release', 'create', folder, '--repo', repository, '--target', 'main', '--title', folder, '--notes', '', '--prerelease', '--latest=false');
    },
    download(folder, names, to) {
      for (const name of names) run('release', 'download', folder, '--repo', repository, '--pattern', name, '--dir', to);
    },
    upload(folder, paths) {
      seen.delete(folder);
      run('release', 'upload', folder, ...paths, '--repo', repository);
    },
    rename(folder, from, to) { api('--method', 'PATCH', change(folder, from), '-f', `name=${to}`, '--silent'); },
    remove(folder, name) { api('--method', 'DELETE', change(folder, name), '--silent'); },
    describe(folder, title, text) {
      api('--method', 'PATCH', `repos/${repository}/releases/${look(folder).id}`, '-f', `name=${title}`, '-f', `body=${text}`, '--silent');
    },
  };
}
