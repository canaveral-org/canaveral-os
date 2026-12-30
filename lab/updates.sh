#!/bin/sh
# Machines that keep themselves up to date. Nobody types on them, except to
# choose a setting or to look. Run inside the lab after:
#   build.sh 1; build.sh 2; build.sh 3 --broken; signing.sh build
# Usage: updates.sh [PART...]     runs these parts, or all, at the same time
# The part "core" is not in "all". It needs images with CANAVERAL_OS_DAEMON:
# release 1 with a canaverald that works, release 2 with one that stops at once.
set -eu
here=$(dirname "$0")
. "$here/lib.sh"
. "$here/steps.sh"
new_keys=$work/new-keys
server='systemctl start canaveral-os-update.service'
now='systemctl start canaveral-os-update-now.service'

# A machine named NODE with release 1, and a server of its own on PORT.
machine() { # NODE PORT [QEMU OPTION...]
  node=$1 mirror=$work/mirror-$1 mirror_port=$2
  shift 2
  dir=$(node_dir "$node")
  rm -rf "$dir" "$mirror"
  mkdir -p "$dir" "$mirror"
  mkdir -m 700 "$dir/monitor"
  trap 'node_stop "$node"; mirror_stop' EXIT
  mirror_start
  node_install "$node"
  power_on "$@"
  # Only here, before the trial begins, and only once: nothing of the system ran.
  if firmware_stuck; then
    echo "note: the firmware stopped before the kernel, so this machine starts again from new"
    qemu=$(cat "$dir/qemu.pid")
    kill "$qemu"
    for _ in $(seq 100); do runs "$qemu" || break; sleep 0.1; done
    if runs "$qemu"; then die "the machine that stopped does not end"; fi
    rm -f "$dir/qemu.pid" "$dir/serial.sock" "$dir/monitor/sock"
    mv "$dir/serial.log" "$dir/stopped.log"
    node_install "$node"
    power_on "$@"
  fi
  booted 1 0
}
# Not for a process that ended and that nobody asked about yet.
runs() { kill -0 "$1" 2>/dev/null && ! grep -q '^State:.*Z' "/proc/$1/status" 2>/dev/null; }
power_on() { node_start "$node" -monitor "unix:$dir/monitor/sock,server=on,wait=off" "$@"; }
says() { # says "description" STATE "part of the message"
  report=$(run "cat /run/canaveral-os/update.json") || die "$1: there is no status"
  printf '%s\n' "$report" | tail -n 1 | node -e 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))' || die "$1: not JSON: $report"
  expect "$1" "$report" "\"state\":\"$2\",\"message\":\"[^\"]*$3"
}
boot_files() { run "ls /efi/EFI/Linux"; }
# Hours that begin and end this many hours from now.
hours() { node -p 'process.argv.slice(1).map(hours => new Date(Date.now() + hours * 36e5).toISOString().slice(11, 13)).join("-")' "$1" "$2"; }

# Three releases in a row on each track. Release 5 has new keys, and the machine
# finds it in another folder of the server.
follows() { # TRACK PORT
  machine "$1" "$2"
  publish 1 "$1"
  case $1 in
    nightly) follow nightly "night=$(hours 0 3)" ;;
    *) follow "$1" ;;
  esac
  for version in 2 4 5; do
    if [ "$version" = 5 ]; then keys=$new_keys; fi
    off=$(log_size "$node")
    publish "$version" "$1"
    if [ "$1" = stable ]; then
      run "$server" || die "the check failed"
      says "the stable track waits for approval" waiting "Release $version is available and waits for approval"
      later "$now"
    fi
    boot_probe "$version" "$off"
    if [ "$1" = stable ]; then boot_console "$version"; blessed "$version"; fi
    echo "ok: the $1 machine runs release $version"
  done
  booted 5 "$off"
  blessed 5
  expect "release 5 stays" "$(boot_files)" 'canaveral_5\.efi'
}
part_dev() { follows dev 8081; }
part_nightly() { follows nightly 8082; }
part_stable() { follows stable 8083; }

# Release 3 fails its check. It is undone and skipped, and a good one follows.
part_failure() {
  machine failure 8084
  publish 1; publish 3
  off=$(log_size "$node")
  follow dev
  node_wait "$node" "canaveral-health: FAIL" "$off" 900 || die "release 3 never started"
  booted 1 "$off"
  [ "$(starts 3 "$off")" = 3 ] || die "expected 3 starts of release 3"
  says "the machine says what happened" idle "Release 3 did not work on this machine, so release 1 runs again"
  run "$server; $now" || die "the check failed"
  says "release 3 is skipped" idle "Release 3 is skipped, because it failed on this machine"
  [ "$(starts 3 "$off")" = 3 ] || die "release 3 started again"
  # A release that is newer than this one, but not than the bad one.
  off=$(log_size "$node")
  publish 2
  later "$server"
  booted 2 "$off"
  blessed 2
  run "$server" || die "the check failed"
  says "release 3 stays skipped after its files are gone" idle "Release 3 is skipped, because it failed on this machine"
}

# Canaveral itself is a part of the check.
part_core() {
  [ -n "${CANAVERAL_OS_DAEMON:-}" ] || die "these images have no canaverald"
  machine core 8090
  publish 1; publish 2
  off=$(log_size "$node")
  follow dev
  node_wait "$node" "canaveral-health: FAIL: canaverald did not reach its installed role" "$off" 900 || die "release 2 never started"
  booted 1 "$off"
  [ "$(starts 2 "$off")" = 3 ] || die "expected 3 starts of release 2"
  says "the machine says what happened" idle "Release 2 did not work on this machine, so release 1 runs again"
}

# Release 3 hangs in its check, or the whole machine stops.
hangs() { # HOW MINUTES
  publish 3
  follow dev install=approval restart=no
  run "echo $1 > /var/lib/canaveral-break; $now" 600 || die "the update failed"
  # One try is enough to see it.
  run "mv /efi/EFI/Linux/canaveral_3+3-0.efi /efi/EFI/Linux/canaveral_3+1-0.efi && sync" >/dev/null || die "release 3 is not there"
  reboot_node; off=$reboot_off
  node_wait "$node" "canaveral-health: this release now " "$off" 300 || die "release 3 never started"
  hung=$(date +%s)
  node_wait "$node" "canaveral-health: OK release 1" "$off" "$(($2 * 60))" || die "the machine still hangs after $2 minutes"
  echo "ok: a release that hangs is undone after $(($(date +%s) - hung)) seconds"
  booted 1 "$off"
  [ "$(starts 3 "$off")" = 1 ] || die "expected one start of release 3"
  says "the machine says what happened" idle "Release 3 did not work on this machine, so release 1 runs again"
}
part_hang() { machine hang 8085; hangs wait 14; }
part_freeze() { machine freeze 8086 -device i6300esb; hangs freeze 5; }

# What the user can choose: another track, an older release, the previous one.
part_choices() {
  machine choices 8087
  publish 1 stable; publish 2; publish 2 nightly
  follow nightly "night=$(hours 5 6)"
  run "$server" || die "the check failed"
  says "the nightly track waits for the night" waiting "Release 2 is available and is installed between"
  follow dev install=approval
  off=$(log_size "$node")
  later "$now"
  booted 2 "$off"
  blessed 2
  follow stable install=at-once
  run "$server; $now" || die "the check failed"
  says "a track with only older releases waits" waiting "The newest release of the stable track is 1, older than 2"
  off=$(log_size "$node")
  follow stable install=at-once older=yes
  later "$server"
  booted 1 "$off"
  blessed 1
  expect "release 2 stays on the disk" "$(boot_files)" 'canaveral_2+0-10\.efi'
  run "$server" || die "the check failed"
  says "the older release stays" idle "Release 1 is the newest"
  off=$(log_size "$node")
  later "systemctl start canaveral-os-go-back.service"
  booted 2 "$off"
  blessed 2
  expect "release 2 counts as good again" "$(boot_files)" 'canaveral_2\.efi'
  follow dev
  mirror_stop
  if run "$server"; then die "the check worked without a server"; fi
  says "the machine says that it cannot reach the server" failed "did not answer. This machine keeps running release 2"
  run "systemctl is-active canaveral-health.service" >/dev/null || die "the machine does not keep running"
  mirror_start
  run "$server" || die "the check failed"
  says "the server is back" idle "Release 2 is the newest"
}

# The way back is gone, or leads to a release that is damaged by now.
part_back() {
  machine back 8091
  publish 1; publish 2
  off=$(log_size "$node")
  follow dev
  booted 2 "$off"
  blessed 2
  follow dev install=approval
  publish 4
  run "$server" || die "the check failed"
  expect "the machine can go back to release 1" "$(run "cat /run/canaveral-os/update.json")" '"previousVersion":"1"'
  # An update makes room first. Going back in the middle of it stops it.
  echo "stall root-$lab_arch.raw 60" > "$mirror/.fault"
  run "systemctl start --no-block canaveral-os-update-now.service" || die "cannot start the update"
  served "stall .*root-$lab_arch.raw"
  if run "systemctl start canaveral-os-go-back.service"; then die "the machine goes back to a release that is gone"; fi
  says "release 1 is gone" failed "There is no previous release on this machine"
  rm "$mirror/.fault"
  off=$(log_size "$node")
  later "$now"
  booted 4 "$off"
  blessed 4
  # Without the start of its system, release 2 cannot run any more.
  run "dd if=/dev/zero of=/dev/canaveral/canaveral_2 bs=1M count=1 conv=notrunc,fsync" >/dev/null || die "cannot damage release 2"
  off=$(log_size "$node")
  later "systemctl start canaveral-os-go-back.service"
  booted 4 "$off"
  [ "$(starts 2 "$off")" = 3 ] || die "expected 3 starts of release 2"
  says "the machine says what happened" idle "Release 2 did not work on this machine, so release 4 runs again"
  expect "release 4 is not on trial again" "$(boot_files)" 'canaveral_4\.efi'
}

# Power cuts and broken downloads. The machine waits for approval, so it does
# nothing while it is prepared.
prepare() { # NODE PORT
  machine "$1" "$2"
  publish 1
  follow dev install=approval
  pack=canaveral-dev_1.network-$lab_arch.raw
  run "mkdir -p /var/lib/canaveral-os/driver-packs && /usr/lib/systemd/systemd-pull raw --direct --verify=no http://10.0.2.2:$mirror_port/$(basename "$(track_folder dev)")/$pack /var/lib/canaveral-os/driver-packs/canaveral-network_1.raw && sync" ||
    die "cannot download the network pack"
  publish 2
  files="SHA256SUMS SHA256SUMS.gpg root-$lab_arch.raw root-$lab_arch-verity.raw network-$lab_arch.raw boot-$lab_arch.efi"
  later "systemctl poweroff"
  for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || break; sleep 1; done
  [ ! -f "$dir/qemu.pid" ] || die "the machine does not turn off"
  mv "$dir/disk.raw" "$dir/prepared.raw"
}
again() {
  node_stop "$node"; sleep 1
  cp --sparse=always "$dir/prepared.raw" "$dir/disk.raw"
  rm -f "$dir"/serial.* "$dir/monitor/sock" "$mirror/.fault"
  : > "$mirror.log"
  power_on
  booted 1 0
}
served() { # wait until the server says LINE
  for _ in $(seq 600); do grep -q -- "$1" "$mirror.log" && return 0; sleep 0.1; done
  die "the machine never got that far: $1"
}
# After the cut the machine starts one of the two, and in the end release 2.
recovers() { # OFFSET
  rm -f "$mirror/.fault"
  node_wait "$node" "canaveral-health: OK release" "$1" 300 || die "the machine does not start"
  if node_log "$node" "$1" | grep -a -q "canaveral-health: OK release 1"; then
    came=1
    booted 1 "$1"
    after=$(log_size "$node")
    later "$now"
    booted 2 "$after"
  else
    came=2
    booted 2 "$1"
  fi
  # It can have passed its check before the cut, so look at the name of its file.
  run "for _ in \$(seq 60); do [ ! -e /efi/EFI/Linux/canaveral_2.efi ] || break; sleep 1; done; test -e /efi/EFI/Linux/canaveral_2.efi" 90 ||
    die "release 2 does not count as good"
  run "test -e /var/lib/canaveral-os/driver-packs/canaveral-network_2.raw" || die "release 2 has no driver pack"
}
part_downloads() {
  prepare downloads 8088
  again
  for file in $files; do
    echo "cut $file 60" > "$mirror/.fault"
    if run "$now" 600; then die "an update without all of $file worked"; fi
    says "a cut in $file is noticed" failed "This machine keeps running release 1"
    if boot_files | grep -q 'canaveral_2'; then die "release 2 can start without all of $file"; fi
  done
  for file in $files; do
    again
    echo "stall $file 60" > "$mirror/.fault"
    run "systemctl start --no-block canaveral-os-update-now.service" || die "cannot start the update"
    served "stall .*$file"
    sleep 1
    off=$(log_size "$node")
    monitor system_reset
    recovers "$off"
    [ "$came" = 1 ] || die "release 2 started without all of $file"
    echo "ok: the power fails in the middle of $file"
  done
}
part_power() {
  prepare power 8089
  for delay in 0 0.1 0.2 0.4 0.8 2 5 12; do
    again
    run "systemctl start --no-block canaveral-os-update-now.service" || die "cannot start the update"
    served "done .*boot-$lab_arch.efi"
    sleep "$delay"
    # From here on, because release 2 can have started before the cut.
    off=$(log_size "$node")
    monitor system_reset
    recovers "$off"
    echo "ok: the power fails $delay seconds after the last download, then release $came starts"
  done
}

[ $# -gt 0 ] || set -- dev nightly stable failure hang freeze choices back downloads power
running=
for part in "$@"; do
  (step "$part"; began=$(date +%s); "part_$part"; echo "ok: $part, after $(($(date +%s) - began)) seconds") > "$work/$part.log" 2>&1 &
  running="$running $part:$!"
done
# Stop all machines when somebody stops the trial.
trap 'for part in $running; do kill "${part#*:}" 2>/dev/null || true; done; exit 130' INT TERM
failed=
for part in $running; do
  wait "${part#*:}" || failed="$failed ${part%:*}"
  cat "$work/${part%:*}.log"
done
[ -z "$failed" ] || { echo "FAIL:$failed" >&2; exit 1; }
step "PASS"
