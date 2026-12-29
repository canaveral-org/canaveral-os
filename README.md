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

Run `./dev check` before pushing. It checks syntax and runs the image and PR description fixtures without starting a VM. Use Node.js 24 or newer with `rsync`, `jq`, `gpg` and OpenSSL 3 or newer. On Linux, put `cc` and `modinfo` on your path for the module fixture. The hosted `os-ci` check validates syntax. When a change can affect the image, it also builds the image for arm64 and x86-64, checks its size and contents, and runs the A/B trial in QEMU. On x86-64 it also installs a machine from the medium, sets up its connection with only a keyboard, encrypts its data, cuts its power and starts from memory. `lab/operator-scenario.sh` and `lab/product-scenario.sh` also need the programs of Canaveral, so run those in the lab.

Record the tested commit, commands, results and any missing boot trials in the PR. For image or boot changes, also verify the installed VM on each affected architecture before claiming readiness.
