// Decides in a workflow whether there is something to build or to move, and
// refuses to go on while the keys are not protected. Prints name=value lines.
//
//   plan.mjs dev [FROM]     FROM is the release that the trial updates from
//   plan.mjs nightly
//   plan.mjs stable [VERSION]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVersion, compareVersions, isVersion, versions } from './lists.mjs';
import { fromEnvironment } from './release.mjs';

const core = 'canaveral-org/canaveral';
const source = path => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/// Whether a change to Canaveral can reach canaverald. The console, the SDK and
/// the tools are no part of it. Anything not known to be harmless counts.
export const reachesDaemon = paths => paths.some(path =>
  !/^(?:docs|tools|\.github|src\/sdk|src\/apps\/console)\/|(?:^|\/)[^/]+\.md$|^(?:LICENSE|\.gitignore|\.gitattributes|renovate\.json|package(?:-lock)?\.json|deny\.toml)$/.test(path));

/// The two environments hold the keys. GitHub makes a missing one by itself,
/// open to every branch, when a job asks for it.
export function unprotected(name, environment, branches) {
  if (!environment) return `The environment ${name} does not exist`;
  const policy = environment.deployment_branch_policy;
  if (!policy?.custom_branch_policies || branches.length !== 1 || branches[0].name !== 'main' || (branches[0].type ?? 'branch') !== 'branch') {
    return `The environment ${name} is not limited to the branch main`;
  }
  if (name === 'os-stable') {
    const reviewers = environment.protection_rules?.filter(rule => rule.type === 'required_reviewers').flatMap(rule => rule.reviewers ?? []) ?? [];
    if (!reviewers.length || environment.can_admins_bypass !== false) return `The environment ${name} opens without an approval`;
    // Any one of several can approve, and so can everybody in a team.
    if (reviewers.length > 1 || reviewers[0].type !== 'User') return `More people than the owner can approve in the environment ${name}`;
  }
  return null;
}

/// The newest dev build, and what its trial updates from: the newest nightly
/// build, or for the first nightly one the dev build before it. Without either
/// there is no update to try, so nothing goes to nightly.
export function nightlyChoice(dev, nightly) {
  const [version, last] = dev;
  if (nightly.length) return version && compareVersions(version, nightly[0]) > 0 ? { version, from: nightly[0], track: 'nightly', after: nightly[0] } : null;
  return last ? { version, from: last, track: 'dev', after: 'none' } : null;
}

const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
const api = path => JSON.parse(run('gh', 'api', path));
function optional(path) {
  try { return api(path); } catch (error) {
    if (/HTTP 404/.test(error.stderr)) return null;
    throw error;
  }
}

function guard(repository, name) {
  const environment = optional(`repos/${repository}/environments/${name}`);
  const branches = environment ? optional(`repos/${repository}/environments/${name}/deployment-branch-policies`)?.branch_policies ?? [] : [];
  const problem = unprotected(name, environment, branches);
  if (problem) throw new Error(problem);
}

// Whether something changed since the newest dev build that can reach a machine.
function changed({ os, canaveral }, coreCommit, work) {
  try {
    if (run('sh', source('tools/ci/image-scope.sh'), os.commit).trim() !== 'image=false') return 'Canaveral OS changed';
  } catch { return 'Canaveral OS no longer has the commit of the newest build'; }
  if (canaveral.commit === coreCommit) return null;
  const clone = join(work, 'core');
  run('git', 'clone', '--quiet', '--bare', '--filter=blob:none', '--single-branch', '--branch', 'main', `https://github.com/${core}.git`, clone);
  let paths;
  try {
    paths = run('git', '-C', clone, '-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', canaveral.commit, coreCommit).split('\n').filter(Boolean);
  } catch { return 'Canaveral no longer has the commit of the newest build'; }
  return reachesDaemon(paths) ? 'Canaveral changed' : null;
}

async function main([track, wanted = ''], env) {
  const say = text => console.error(text);
  const print = values => { for (const [name, value] of Object.entries(values)) console.log(`${name}=${value}`); };
  const repository = env.GITHUB_REPOSITORY;
  if (!['dev', 'nightly', 'stable'].includes(track) || !repository) throw new Error('Usage: plan.mjs dev [FROM] | nightly | stable [VERSION]');
  if (env.GITHUB_REF !== 'refs/heads/main') throw new Error('Builds come only from main');
  if (!existsSync(source('signing/boot.crt'))) {
    say('Nothing to do: signing/ has no public keys yet, so nobody can sign a build.');
    return print({ go: false });
  }
  guard(repository, track === 'stable' ? 'os-stable' : 'os-dev');
  const work = mkdtempSync(join(tmpdir(), 'plan-'));
  try {
    const release = fromEnvironment(work, env);
    const dev = versions(release.read('dev').releases);
    const describe = release.describe;
    if (track === 'dev') {
      if (wanted && wanted !== 'none' && !dev.includes(wanted)) throw new Error(`Release ${wanted} is not on dev`);
      if (env.GITHUB_EVENT_NAME === 'schedule') {
        const { workflow_runs: runs } = api(`repos/${repository}/actions/workflows/dev-build.yaml/runs?per_page=30`);
        const busy = runs.find(({ id, status }) => String(id) !== env.GITHUB_RUN_ID && status !== 'completed');
        if (busy) { say(`Nothing to do: run ${busy.run_number} is still building.`); return print({ go: false }); }
      }
      const [coreCommit] = run('git', 'ls-remote', `https://github.com/${core}.git`, 'refs/heads/main').split('\t');
      if (!/^[0-9a-f]{40}$/.test(coreCommit)) throw new Error('Canaveral has no main branch');
      const reason = dev.length ? changed(await describe('dev', dev[0]), coreCommit, work) : 'There is no dev build yet';
      if (!reason) { say(`Nothing to do: nothing changed since ${dev[0]} that can reach a machine.`); return print({ go: false }); }
      const { created_at: created } = api(`repos/${repository}/actions/runs/${env.GITHUB_RUN_ID}`);
      const version = buildVersion(created, env.GITHUB_RUN_NUMBER, env.GITHUB_RUN_ATTEMPT);
      say(`${reason}, so this builds ${version}.`);
      return print({ go: true, version, core: coreCommit, from: wanted === 'none' ? '' : wanted || (dev[0] ?? '') });
    }
    const nightly = versions(release.read('nightly').releases);
    if (track === 'nightly') {
      const choice = nightlyChoice(dev, nightly);
      if (!choice) { say(nightly.length ? 'Nothing to do: nightly already has the newest dev build.' : 'Nothing to do: the first nightly build needs two dev builds, to try an update.'); return print({ go: false, protected: true }); }
      say(`${choice.version} is tried, also as an update of ${choice.from}.`);
      return print({ go: true, protected: true, ...choice, commit: (await describe('dev', choice.version)).os.commit });
    }
    const version = wanted || nightly[0];
    if (!isVersion(version) || !nightly.includes(version)) throw new Error(`Release ${version ?? ''} is not on nightly`);
    const { os, canaveral, debian } = await describe('nightly', version);
    say(`${version} waits for approval: Canaveral OS ${os.commit}, Canaveral ${canaveral.commit}, Debian packages of ${debian}.`);
    print({ go: true, version });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch(error => { console.error(error.stderr || error.message); process.exitCode = 1; });
}
