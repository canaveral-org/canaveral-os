#!/bin/sh
# Build one Canaveral OS release inside the lab VM.
# Usage: build.sh VERSION [--x86-64] [--product] [--broken] [--measure | --policy FILE]
# The image has a root shell on its serial console, for the lab scripts. With
# --product it is the image that people get, and the build fails when it has any
# way to log in.
# Output: releases/VERSION/ in the work directory or its pair-x86-64 subdirectory.
set -eu
version=${1:-}
case $version in ''|.*|*[!A-Za-z0-9.-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
shift
target=
if [ "${1:-}" = --x86-64 ]; then target=x86-64; shift; fi
lab=--lab
if [ "${1:-}" = --product ]; then lab=; shift; fi
broken=${CANAVERAL_OS_BROKEN:-}
if [ "${1:-}" = --broken ]; then broken=1; shift; fi
measure=0
policy=
case $#:${1:-} in
  0:) ;;
  1:--measure) measure=1 ;;
  2:--policy)
    measure=1
    case $2 in /*) policy=$2 ;; *) policy=$PWD/$2 ;; esac
    if [ ! -f "$policy" ] || [ ! -r "$policy" ]; then
      echo "Image policy is missing or unreadable: $policy" >&2
      exit 2
    fi ;;
  *) echo "usage: build.sh VERSION [--x86-64] [--product] [--broken] [--measure | --policy FILE]" >&2; exit 2 ;;
esac
src=${CANAVERAL_OS_SRC:-$(cd "$(dirname "$0")/.." && pwd -P)}
[ -f "$src/mkosi.conf" ] || { echo "Canaveral OS source has no mkosi.conf: $src" >&2; exit 2; }
src=$(cd "$src" && pwd -P)
. "$src/lab/lib.sh"
case $work in /?*) ;; *) echo "CANAVERAL_OS_WORK must be an absolute path" >&2; exit 2 ;; esac
if [ "$target" = x86-64 ]; then x86_pair; fi
case $keys in /?*) ;; *) echo "CANAVERAL_OS_KEYS must be an absolute path" >&2; exit 2 ;; esac
if ! command -v node >/dev/null; then
  echo "Checking the split image requires Node.js on the builder" >&2
  exit 2
fi
if [ "$measure" = 1 ]; then
  if ! command -v fsck.erofs >/dev/null || ! command -v jq >/dev/null; then
    echo "Measuring an image requires fsck.erofs and jq on the builder" >&2
    exit 2
  fi
  if ! node -e 'process.exit(typeof require("node:zlib").zstdDecompressSync === "function" ? 0 : 1)' &&
      ! command -v zstd >/dev/null; then
    echo "Measuring an image requires zstd on the builder when Node.js lacks it" >&2
    exit 2
  fi
fi
# A cross-build can otherwise put the builder's ARM programs on an x86 disk.
is_x86() {
  (cd "$src" && node --input-type=module -e '
    import { isTargetElf } from "./tools/build/debian-os/update-libraries.mjs";
    if (!isTargetElf(process.argv[1], 62)) process.exit(1); // EM_X86_64
  ' "$1")
}
# The programs of this repository. Without libraries of its own the connection
# screen can be the only program that it may run. Naming the target keeps that
# away from what cargo itself runs on the builder.
rust=$(uname -m | sed 's/^arm64$/aarch64/')-unknown-linux-gnu
compile() {
  RUSTFLAGS='-C target-feature=+crt-static' cargo build --quiet --release --locked --target "$rust" \
    --manifest-path "$src/$1/Cargo.toml" --target-dir "$work/$1"
}
connection=${CANAVERAL_OS_CONNECTION:-$work/connection/$rust/release/canaveral-connection}
setup=${CANAVERAL_OS_SETUP:-$work/setup/$rust/release/canaveral-setup}
[ -n "${CANAVERAL_OS_CONNECTION:-}" ] || compile connection
[ -n "${CANAVERAL_OS_SETUP:-}" ] || compile setup
if [ "$target" = x86-64 ] && ! { is_x86 "$connection" && is_x86 "$setup"; }; then
  echo "Set CANAVERAL_OS_CONNECTION and CANAVERAL_OS_SETUP to a canaveral-connection and a canaveral-setup for x86-64" >&2
  exit 2
fi
daemon=${CANAVERAL_OS_DAEMON:-}
if [ -n "$daemon" ]; then
  core=${CANAVERAL_CORE_SRC:-/core}
  unit=$core/src/apps/daemon/install/fixtures/canaveral-core.service
  if [ ! -f "$daemon" ] || [ ! -x "$daemon" ] || [ ! -f "$unit" ]; then
    echo "The core trial needs the built daemon and its matching installer unit" >&2
    exit 2
  fi
fi
# Keep the previous lab release reachable until this build passes its checks.
mkdir -p "$work/tree" "$work/cache/packages" "$work/releases"
out=$(mktemp -d "$work/releases/.build-$version.XXXXXXXX")
trap 'rm -rf "$out"' EXIT
trap 'exit 130' INT TERM
rsync -a --delete --exclude='/mkosi.output' --exclude='/mkosi.cache' \
  --include='/mkosi.*' --exclude='/*' "$src/" "$work/tree/"
# mkosi exposes the build tree as SRCDIR in its host-side script sandbox.
# The sync above removes these inputs before the next build.
rsync -a --exclude='*.test.mjs' "$src/tools/build/" "$work/tree/mkosi.inventory/"
mkdir -p "$work/tree/mkosi.postinst.d"
install -m 0755 "$src/lab/capture-inventory.sh" "$work/tree/mkosi.postinst.d/60-capture-inventory"
# Only the disk builder writes a repart definition. The source checkout
# stays read-only and the directory-based development image keeps its kernel.
mkdir -p "$work/tree/mkosi.finalize.d"
install -m 0755 "$src/lab/split-core.sh" "$work/tree/mkosi.finalize.d/45-split-core"
install -m 0755 "$src/lab/omit-root-kernel.sh" "$work/tree/mkosi.finalize.d/50-omit-kernel"
mkdir -p "$work/tree/mkosi.extra/usr/lib/canaveral-os"
install -m 0755 "$connection" "$work/tree/mkosi.extra/usr/lib/canaveral-os/canaveral-connection"
licenses() { node "$src/tools/build/rust-licenses.mjs" "$src/$1" "$rust"; }
licenses connection > "$work/tree/mkosi.extra/usr/lib/canaveral-os/canaveral-connection.licenses"
mkdir -p "$work/tree/mkosi.setup"
install -m 0755 "$setup" "$work/tree/mkosi.setup/canaveral-setup"
licenses setup > "$work/tree/mkosi.setup/canaveral-setup.licenses"
cp -R "$src/setup/repart.d" "$src/setup/encrypted.d" "$work/tree/mkosi.setup/"
# The lab signs with keys of its own, which only this work directory knows.
[ -e "$keys" ] || sh "$src/tools/signing/make-keys.sh" make "$keys"
set -- --extra-tree="$keys/image"
if [ -n "$lab" ]; then
  cp -R "$src/lab/console" "$work/tree/mkosi.lab"
  set -- "$@" --extra-tree="$work/tree/mkosi.lab"
fi
if [ -n "$daemon" ]; then
  # Registry clients use the system CA bundle and the link's DNS servers.
  # Keep the plain OS baseline independent of the daemon's dependencies.
  set -- "$@" --package=ca-certificates --package=systemd-resolved --profile=daemon
  # The unprivileged service needs to read its non-secret configuration.
  umask 022
  tree=$work/tree/mkosi.extra
  units=$tree/usr/lib/systemd/system
  mkdir -p "$tree/usr/lib/canaveral-core" "$tree/usr/lib/sysusers.d" \
    "$tree/etc/canaveral-core" "$units/canaveral-health.service.d" \
    "$tree/usr/lib/systemd/resolved.conf.d" "$units/systemd-resolved.service.d"
  # Read the dynamic resolver file on /run without a local DNS listener
  # or public fallback servers on isolated links.
  ln -s /run/systemd/resolve/resolv.conf "$tree/etc/resolv.conf"
  printf '%s\n' '[Resolve]' 'FallbackDNS=' 'DNSStubListener=no' 'LLMNR=no' 'MulticastDNS=no' \
    > "$tree/usr/lib/systemd/resolved.conf.d/10-canaveral.conf"
  # On first boot the separate /var is empty. Let tmpfiles create /var/tmp
  # before resolved enters its private mount namespace.
  printf '%s\n' '[Unit]' 'After=systemd-tmpfiles-setup.service' \
    > "$units/systemd-resolved.service.d/10-canaveral.conf"
  install -m 0755 "$daemon" "$tree/usr/lib/canaveral-core/canaverald"
  if [ "$target" = x86-64 ] && ! is_x86 "$tree/usr/lib/canaveral-core/canaverald"; then
    echo "The x86-64 trial needs an x86-64 canaverald" >&2
    exit 2
  fi
  install -m 0644 "$unit" "$units/canaveral-core.service"
  install -m 0644 "$src/mkosi.profiles/dev/mkosi.extra/usr/lib/sysusers.d/canaveral-core.conf" \
    "$tree/usr/lib/sysusers.d/canaveral-core.conf"
  # A real node gets its name when it joins a cluster, so its image has none.
  config='{}'
  [ -z "$lab" ] || config='{"installation_name":"Canaveral OS lab","node_name":"canaveral-os-lab"}'
  printf '%s\n' "$config" > "$tree/etc/canaveral-core/config.json"
  printf '%s\n' '[Unit]' 'Wants=canaveral-core.service' 'After=canaveral-core.service' \
    '[Service]' 'Environment=CANAVERAL_HEALTH_CORE=1' > "$units/canaveral-health.service.d/core.conf"
fi
if [ "$broken" = 1 ]; then
  # A deliberately bad release: identical except that its health probe fails, or
  # does what the machine has in a file.
  mkdir -p "$work/broken/usr/lib/canaveral-os"
  cat > "$work/broken/usr/lib/canaveral-os/break-health" <<'BREAK'
case $(cat /var/lib/canaveral-break 2>/dev/null) in
  wait) say "this release now waits forever"; sleep infinity ;;
  freeze) say "this release now stops the kernel"; sleep 1; echo 0 > /proc/sys/kernel/panic; echo c > /proc/sysrq-trigger ;;
esac
BREAK
  set -- "$@" --extra-tree="$work/broken"
fi
cd "$work/tree"
mkosi --architecture="$lab_arch" --image-version="$version" \
  --package-cache-dir="$work/cache/packages" \
  --cache-dir="$work/cache" \
  --output-dir="$out" \
  --secure-boot=yes --secure-boot-auto-enroll=no \
  --secure-boot-key="$keys/boot.key" --secure-boot-certificate="$keys/boot.crt" \
  "$@" -f build
root_slot=$out/canaveral_$version.root-$lab_arch.raw
boot_file=$out/canaveral_$version.efi
node "$src/lab/trim-slot.mjs" "$root_slot" "$out/canaveral_$version.root-$lab_arch-verity.raw"
# Check both split files before replacing the previous release, even when
# the builder is not producing the optional full measurement.
variant=plain
if [ -n "$daemon" ]; then variant=daemon; fi
set -- "$out"/canaveral-*_"$version".raw
[ -e "$1" ] || shift
node "$src/lab/check-core-size.mjs" "$variant" "$lab_arch" "$root_slot" "$boot_file" "$@"
# shellcheck disable=SC2086 # nothing, or one word
node --no-warnings "$src/lab/check-core-files.mjs" $lab "$root_slot" "$boot_file" "$@"
if [ "$measure" = 1 ]; then
  set --
  if [ -n "$policy" ]; then set -- --policy "$policy"; fi
  node "$src/tools/build/debian-os.mjs" measure "$root_slot" "$boot_file" \
    --inventory "$out/inventory.json" "$@" > "$out/measurement.json"
  expected=$lab_arch
  if [ "$lab_arch" = x86-64 ]; then expected=amd64; fi
  jq -e --arg arch "$expected" '.architecture == $arch' "$out/measurement.json" >/dev/null ||
    { echo "Boot image architecture does not match $lab_arch" >&2; exit 1; }
fi
release=$work/releases/$version
rm -rf "$release"
mv "$out" "$release"
trap - EXIT
ls -l "$release"
if [ -n "$lab" ]; then
  echo "This release has a root shell on its serial console, so it is only for the lab. --product builds the one for real machines."
fi
