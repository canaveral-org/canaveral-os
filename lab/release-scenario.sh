#!/bin/sh
# Tries the files that machines download, before they do. Nobody can log in to
# these machines, so this only reads their console and their disks.
#   - new: a disk that starts with the release
#   - update: a machine on the previous release finds this one, installs it and
#     keeps it
#   - back: the same, but the system arrives damaged, so the previous release
#     runs again
# Usage: release-scenario.sh CANDIDATE VERSION [FOLDER PREVIOUS]
# CANDIDATE holds the release and its signed list, from tools/release/release.mjs,
# and FOLDER holds the release PREVIOUS. Without that, only "new" runs. Needs
# root, and CANAVERAL_OS_KEYS with the public keys. Set CANAVERAL_OS_DAEMON when
# the release has canaverald, which then has to run as well.
set -eu
here=$(dirname "$0")
. "$here/lib.sh"
. "$here/steps.sh"
case $# in 2|4) ;; *) sed -n '9p' "$0" >&2; exit 2 ;; esac
candidate=$(cd "$1" && pwd -P) version=$2
[ $# -eq 2 ] || previous_folder=$(cd "$3" && pwd -P)
previous=${4:-}
work=$work/release-trial
# An emulated processor needs far longer to start a machine than a real one. An
# update also waits two minutes for the right time, which nobody tells here.
case $lab_accel in kvm*) boot_limit=600 ;; *) boot_limit=2400 ;; esac
case $lab_arch in arm64) efi=AA64 small=aa64 ;; *) efi=X64 small=x64 ;; esac

# The disk of a machine with release VERSION from FOLDER, laid out as the
# installer does it, with these lines as its settings.
disk() { # FOLDER VERSION [SETTING...]
  _from=$(ls "$1"/canaveral-*_"$2".boot-"$lab_arch".efi) || die "there is no release $2"
  _from=${_from%.boot-*} _release=$2 _tree=$dir/tree
  shift 2
  rm -rf "$_tree"
  mkdir -p "$_tree/boot/EFI/BOOT" "$_tree/boot/EFI/systemd" "$_tree/boot/EFI/Linux" "$_tree/var/lib/canaveral-os/driver-packs" "$_tree/repart.d"
  cp -R "$keys/image/efi/." "$_tree/boot/"
  cp "$_from.loader-$lab_arch.efi" "$_tree/boot/EFI/BOOT/BOOT$efi.EFI"
  cp "$_from.loader-$lab_arch.efi" "$_tree/boot/EFI/systemd/systemd-boot$small.efi"
  cp "$_from.boot-$lab_arch.efi" "$_tree/boot/EFI/Linux/canaveral_$_release.efi"
  # A release does not count as good without the packs that the machine uses.
  for _pack in network storage wifi; do
    cp "$_from.$_pack-$lab_arch.raw" "$_tree/var/lib/canaveral-os/driver-packs/canaveral-${_pack}_$_release.raw"
  done
  [ $# -eq 0 ] || printf '%s\n' "$@" > "$_tree/var/lib/canaveral-os/update.conf"
  cp "$here"/../setup/repart.d/*.conf "$_tree/repart.d/"
  sed -i "s|/run/canaveral-setup/boot:|/boot:|" "$_tree/repart.d/00-esp.conf"
  sed -i "s|/run/canaveral-setup/var:|/var:|" "$_tree/repart.d/30-var.conf"
  sed -i "s|^Label=.*|Label=canaveral_$_release|; s|^CopyBlocks=.*|CopyBlocks=$_from.root-$lab_arch.raw|" "$_tree/repart.d/10-root-a.conf"
  sed -i "s|^Label=.*|Label=canaveral-verity_$_release|; s|^CopyBlocks=.*|CopyBlocks=$_from.root-$lab_arch-verity.raw|" "$_tree/repart.d/15-root-a-verity.conf"
  systemd-repart --empty=create --size=auto --dry-run=no --seed=random --no-pager \
    --definitions="$_tree/repart.d" --copy-source="$_tree" "$dir/disk.raw" >/dev/null
  rm -rf "$_tree"
  cp "$lab_vars" "$dir/vars.fd"
}
# Where the partition NAME starts, in bytes.
at() { sfdisk -J "$dir/disk.raw" | jq --arg name "$1" '.partitiontable | .sectorsize * (.partitions[] | select(.name == $name) | .start)'; }
boot_files() { mdir -b -i "$dir/disk.raw@@$(at esp)" ::/EFI/Linux; }
# A machine named NODE, with a server of its own on PORT that has the candidate.
machine() { # NODE PORT
  node=$1 mirror=$work/mirror-$1 mirror_port=$2
  dir=$(node_dir "$node")
  rm -rf "$dir" "$mirror" "$mirror.log"
  mkdir -p "$dir" "$mirror"
  trap 'node_stop "$node"; mirror_stop' EXIT
  # The machine first looks a minute after its start, and then every 15 minutes.
  ln -s "$candidate" "$(track_folder dev)"
  mirror_start
  settings="track=dev source=http://10.0.2.2:$mirror_port"
}
secure() { expect "Secure Boot is on" "$(node_log "$node" "$1")" '[Ss]ecure *[Bb]oot.* enabled'; }
no_login() {
  if node_log "$node" 0 | grep -a -q -e 'login:' -e 'root@'; then die "the machine offers a login"; fi
}

part_new() {
  machine new 8101
  disk "$candidate" "$version"
  node_start "$node"
  boot_probe "$version" 0
  secure 0
  no_login
}
part_update() {
  machine update 8102
  # shellcheck disable=SC2086 # one line for each setting
  disk "$previous_folder" "$previous" $settings
  node_start "$node"
  boot_probe "$previous" 0
  secure 0
  boot_probe "$version" 0
  [ "$(starts "$version" 0)" = 1 ] || die "release $version needed more than one start"
  for _ in $(seq 60); do boot_files | grep -q "canaveral_$version\.efi" && break; sleep 2; done
  expect "release $version counts as good" "$(boot_files)" "canaveral_$version\.efi"
  expect "the way back is still there" "$(boot_files)" "canaveral_$previous\.efi"
  no_login
  # As after a power cut.
  node_stop "$node"; sleep 1
  node_start "$node"
  boot_probe "$version" 0
  no_login
}
part_back() {
  machine back 8103
  # shellcheck disable=SC2086 # one line for each setting
  disk "$previous_folder" "$previous" $settings restart=no
  node_start "$node"
  boot_probe "$previous" 0
  for _ in $(seq "$boot_limit"); do grep -q "done .*\.boot-$lab_arch\.efi" "$mirror.log" && break; sleep 1; done
  grep -q "done .*\.boot-$lab_arch\.efi" "$mirror.log" || die "the machine did not download release $version"
  for _ in $(seq 60); do boot_files | grep -q "canaveral_$version+3-0\.efi" && break; sleep 2; done
  sleep 15
  node_stop "$node"; sleep 1
  expect "release $version is installed and has three tries" "$(boot_files)" "canaveral_$version+3-0\.efi"
  dd if=/dev/zero of="$dir/disk.raw" bs=1M count=1 seek="$(at "canaveral_$version")" oflag=seek_bytes conv=notrunc status=none
  node_start "$node"
  boot_probe "$previous" 0
  [ "$(starts "$version" 0)" = 3 ] || die "expected 3 starts of the damaged release, saw $(starts "$version" 0)"
  expect "the damaged release is given up" "$(boot_files)" "canaveral_$version+0-3\.efi"
}

mkdir -p "$work"
parts=new
[ -z "$previous" ] || parts="new update back"
[ -n "$previous" ] || echo "note: there is no previous release, so this does not try an update"
running=
for part in $parts; do
  (step "$part"; began=$(date +%s); "part_$part"; echo "ok: $part, after $(($(date +%s) - began)) seconds") > "$work/$part.log" 2>&1 &
  running="$running $part:$!"
done
trap 'for part in $running; do kill "${part#*:}" 2>/dev/null || true; done; exit 130' INT TERM
failed=
for part in $running; do
  wait "${part#*:}" || failed="$failed ${part%:*}"
  cat "$work/${part%:*}.log"
done
if [ -n "$failed" ]; then
  for part in $failed; do echo "== console of $part"; tail -c 8000 "$work/nodes/$part/serial.log" | strip_escapes || true; done
  echo "FAIL:$failed" >&2
  exit 1
fi
step "PASS"
