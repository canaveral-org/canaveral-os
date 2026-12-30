# Canaveral OS

The Debian-based operating system images for [Canaveral](https://github.com/canaveralorg/canaveral).

The mkosi image definition lives at the repository root. The Apple silicon lab uses Lima and needs a separate Canaveral core checkout to build the daemon and CLI. Keep the two checkouts as siblings or set `CANAVERAL_CORE_SRC` to the core checkout before running `./dev lab`. Run `./dev vm` to exercise the A/B update and rollback in the lab.

A machine only starts and installs signed releases. The lab signs with its own keys, which it makes in its work folder. Set `CANAVERAL_OS_KEYS` to use another folder. `tools/signing/make-keys.sh make FOLDER` makes a set of keys, and `make-keys.sh replace boot|dev|stable FOLDER` replaces one. `tools/signing/sign-list.sh` signs the list of releases of a track. They need `gpg`, OpenSSL 3 or newer and Node.js. Never commit a key.

A machine looks for updates itself, once it follows a track. Its choices are in `/var/lib/canaveral-os/update.conf`, one per line:

| Line | Meaning |
| -- | -- |
| `track=dev`, `nightly` or `stable` | which releases it gets. Without this line it installs nothing |
| `install=at-once`, `night` or `approval` | when it installs them. Normally dev does so at once, nightly at night and stable after approval |
| `night=02-05` | the hours for `night`, in UTC |
| `restart=no` | install, but leave the restart to someone else |
| `older=yes` | once, go to the newest release of the track even when it is older |

`systemctl start canaveral-os-update-now.service` approves the release that waits, and `canaveral-os-go-back.service` returns to the previous one, which gets three tries like a new one. `/run/canaveral-os/update.json` says what the machine is doing. A release that does not start, hangs or fails its health check is undone by itself and then skipped.

`lab/build.sh VERSION --product` builds the image for a real node, which gives nobody a way to log in. Without `--product` the image has a root shell on its serial console, for the trials. `lab/medium.sh VERSION` then makes the install medium of that release. A machine that starts from it changes no disk by itself. It waits until its operator approves one with `canaveral os install`, which also writes the medium with `canaveral os medium`. When the machine has no usable network, its screen asks for the connection.

`lab/memory.sh VERSION [PACK]...` makes the forms of a release that run from memory. One boot file then brings the whole system: over the network, from a USB stick or from a disk. Over the network and from the stick, the machine uses no disk and forgets everything when it restarts. From a disk it keeps its data there. It does not start when nothing says which of the two it is. An update brings its own driver packs, so a release without one that the machine uses falls back.

## Optional runtimes

A runtime is an extra part of the system that a machine only gets when somebody chooses it. This is for machines with the system on a disk. Put the ids in `/var/lib/canaveral-os/runtimes.conf`, one on each line, and run `systemctl start canaveral-os-runtimes.service`. It fetches them and restarts the machine, unless `update.conf` says `restart=no`. Without ids it only shows what the release offers. `/run/canaveral-os/runtimes.json` says what is available, chosen, active or failed, and why.

A release has two files for each runtime and kind of machine: `runtime-ID-ARCH.raw` and its description `runtime-ID-ARCH.json`. The image is a system extension in EROFS for exactly that release. It has files only in `/usr/lib/canaveral-runtimes/ID`, and units with the name `canaveral-runtime-ID`. At each start the machine starts `canaveral-runtime-ID.service` and then runs `check` from that folder, if they are there. The system names no runtime, so a new one does not change it. `lab/runtime.sh` makes an example.

An update brings the chosen runtimes of its release, or does not happen. When a runtime that worked before does not work on a new release, the machine goes back to the release before. A runtime that never worked on this machine is only set aside, and the others stay. It stays off until somebody runs the command again.

## Tracks

Every build is made and signed once, from merged code. The same files then go from track to track, and only the signed list differs.

| Track | Gets a build | Workflow |
| -- | -- | -- |
| dev | after a merge here or in Canaveral that can reach a machine, once it installs, updates and falls back in a VM | `dev-build.yaml` |
| nightly | every night, the newest dev build, once it updates from the last nightly one and the long trials passed on both kinds of machine. Otherwise the last one stays, the run is red and the page of the track says why | `nightly-build.yaml` |
| stable | when the owner starts it for a nightly build and approves that run | `stable-build.yaml` |

The files are in the standing releases `dev-1`, `nightly-1` and `stable-1` on GitHub. The number goes up when the key of the list is replaced. Each release page shows the version, the commits and the Debian packages of its builds. Each build has a `build.json` with the same facts and the checksum of every file.

- **A version means the same files for ever.** It is the date, the number and the attempt of the run, such as `20261228.412.1`. Nothing is published under a version that has other files on any track. After a failed build, start a new run or run all its jobs again.
- **Each track keeps its ten newest builds.** The oldest one goes when an eleventh arrives, after the new list is there. So the previous good build stays available.
- **The signed list protects machines, not GitHub.** Whoever may push a branch here can also change the files of a release. Machines then refuse them, because the list no longer fits.
- **A list counts for 30 days**, and for 400 days on stable. The nightly job renews those of dev and nightly.

### Before the first build

The three workflows do nothing until `signing/` holds the public keys, and they refuse to run while the environments are open to more than `main`. Only the owner does this:

1. Make the keys with `tools/signing/make-keys.sh make FOLDER`, outside this checkout. Keep `offline/` off every computer.
2. Make the environments `os-dev` and `os-stable`. Limit both to the branch `main` by name, and make yourself the only required reviewer of `os-stable`. Turn off there that administrators can bypass the rules. As a reviewer of `os-dev` you also approve the first builds there. Remove that when dev may go on by itself.
3. Store `boot.key` as `BOOT_KEY` and `list-dev.key` as `LIST_KEY` in `os-dev`, and `list-stable.key` as `LIST_KEY` in `os-stable`.
4. Put `boot.crt` and the folder `image` in `signing/` with a pull request. **Merging it starts the first dev build.**
5. For builds after a merge in Canaveral, make the environment `os-build` there, limited to `main`. Store a fine-grained token in it as `OS_BUILD_TOKEN`, with only "Actions: write" on this repository, and set the repository variable `CANAVERAL_OS_BUILDS` to `enabled`. Without them, a check every hour finds those merges.

Then open a pull request from a fork with a job that asks for `os-dev`, and see that GitHub refuses it. `tools/release/workflows.test.mjs` checks the workflows for the same in every pull request.

`lab/publish-scenario.sh` does all of this in a VM, with keys of its own and a folder instead of GitHub.

## Checks

Run `./dev check` before pushing. It checks syntax and runs the image and PR description fixtures without starting a VM. Use Node.js 24 or newer with `rsync`, `jq`, `gpg` and OpenSSL 3 or newer. On Linux, put `cc` and `modinfo` on your path for the module fixture. The hosted `os-ci` check validates syntax. When a change can affect the image, it also builds the image for arm64 and x86-64, checks its size and contents, and runs the A/B trial in QEMU. On x86-64 it also installs a machine from the medium, sets up its connection with only a keyboard, encrypts its data, cuts its power and starts from memory. `lab/operator-scenario.sh` and `lab/product-scenario.sh` also need the programs of Canaveral, so run those in the lab.

Record the tested commit, commands, results and any missing boot trials in the PR. For image or boot changes, also verify the installed VM on each affected architecture before claiming readiness.
