#!/bin/sh
# Acceptance of a system that runs from memory, inside the lab VM after:
#   build.sh 1; memory.sh 1
# and for `disk` and `packs` also: build.sh 2; memory.sh 2; build.sh 3 --broken;
# memory.sh 3
#   network  a machine without a disk starts over the network, and forgets
#            everything when it restarts
#   usb      a USB stick starts a machine that has other disks. None of them
#            changes, and the machine keeps running without the stick
#   disk     the data stays on the disk through an update and a failed one, and
#            another disk with the same names does not change
#   packs    an update without a driver pack that the machine uses falls back.
#            Going back to a release with fewer packs works
#   missing  the disk has lost its data partition, so the machine does not start
#   addon    the file that says where the data is is gone, incomplete or that of
#            a stick, so the machine does not start
#   damaged  the boot file changed, and without Secure Boot the kernel notices
#   rejoin   a machine without a disk loses its power, and joins its cluster
#            again as the same node. Needs CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI
#   size     how much memory it needs
# Usage: memory-scenario.sh [STEP]...     (all but the last two)
set -eu
. "$(dirname "$0")/lib.sh"
node=memory
. "$(dirname "$0")/steps.sh"
. "$(dirname "$0")/cluster.sh"
[ $# -gt 0 ] || set -- network usb disk packs missing addon damaged
case $lab_accel in kvm*) boot_limit=240 ;; *) boot_limit=900 ;; esac

cleanup() { node_stop "$node"; mirror_stop; cluster_stop; }
trap cleanup EXIT
trap 'exit 130' INT TERM

fresh() {
  node_stop "$node"; sleep 1
  dir=$(node_dir "$node")
  rm -rf "$dir"; mkdir -p "$dir"
  mkdir -m 700 "$dir/monitor"
  cp "$lab_vars" "$dir/vars.fd"
}
# A disk with an image of release 1 or another one, $3 megabytes larger.
disk_from() { cp --sparse=always "$releases/$1" "$dir/$2.raw"; truncate -s "+${3:-0}M" "$dir/$2.raw"; }
digest() { sha256sum < "$dir/$1.raw" | cut -d ' ' -f 1; }
network_start() { # network_start FILE [QEMU OPTIONS]
  _file=$1; shift
  node_bare "$node" -netdev "user,id=net,tftp=$releases/1,bootfile=$_file" \
    -device virtio-net-pci,netdev=net,bootindex=1 -nic user,model=rtl8139 "$@"
}
# A disk that is first, last or on USB for the firmware and for Linux.
scsi() { echo "-drive if=none,id=$1,format=raw,file=$dir/$1.raw -device scsi-hd,drive=$1,serial=$1,bootindex=$2"; }
usb_stick() { echo "-drive if=none,id=$1,format=raw,file=$dir/$1.raw -device usb-storage,id=usb-$1,drive=$1,bootindex=$2"; }

facts='findmnt -rn -o SOURCE,FSTYPE,OPTIONS /; cat /sys/dev/block/$(findmnt -rn -o MAJ:MIN /)/dm/uuid /sys/dev/block/$(findmnt -rn -o MAJ:MIN /)/slaves/*/loop/backing_file; findmnt -rn -o SOURCE,FSTYPE /var; echo names: $(ls /dev/canaveral 2>/dev/null); echo packs: $(ls /run/extensions); ls -d /sys/bus/pci/drivers/8139cp; echo failed: $(systemctl --failed --no-legend --plain); systemctl is-active canaveral-memory.service'
in_memory() {
  expect "the system is in memory" "$1" '^/dev/mapper/root erofs ro'
  expect "it is checked while it is read" "$1" '^CRYPT-VERITY-'
  expect "and its file is gone" "$1" '^/canaveral/root.erofs (deleted)$'
  expect "it has its driver pack" "$1" '^packs: canaveral-network_[0-9]*.raw$'
  expect "and the drivers in it" "$1" '^/sys/bus/pci/drivers/8139cp$'
  expect "no service failed" "$1" '^failed:$'
}
keeps_nothing() {
  in_memory "$1"
  expect "its data is in memory" "$1" '^tmpfs tmpfs$'
  expect "it gives no disk a name" "$1" '^names:$'
}

network() {
  step "network: a machine without a disk"
  fresh
  network_start canaveral-memory-net_1.efi; booted 1 0
  # The system in memory is dm-0, on top of two loop devices.
  out=$(run "$facts; echo disks: \$(ls /sys/block | grep -v -e ^loop -e '^dm-0\$')"); printf '%s\n' "$out"
  keeps_nothing "$out"
  expect "it has no disk" "$out" '^disks:$'
  run "echo here > /var/lib/canaveral-marker" >/dev/null || die "cannot write to /var"
  reboot_node; booted 1 "$reboot_off"
  run "[ ! -e /var/lib/canaveral-marker ]" || die "it still knows something after a restart"
  echo "ok: it forgets everything"
}

usb() {
  step "usb: a stick in a machine that has other disks"
  fresh
  disk_from 1/canaveral-memory-usb_1.raw stick; disk_from 1/canaveral_1.raw installed; disk_from 1/canaveral-memory-disk_1.raw memory
  truncate -s 1G "$dir/blank.raw"
  before="$(digest stick) $(digest installed) $(digest memory) $(digest blank)"
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -nic user,model=rtl8139 -monitor "unix:$dir/monitor/sock,server=on,wait=off" \
    -device qemu-xhci $(usb_stick stick 1) -device virtio-scsi-pci $(scsi installed 2) $(scsi memory 3) $(scsi blank 4)
  booted 1 0
  out=$(run "$facts; echo disks: \$(ls /sys/block | grep -c ^sd); findmnt -rn -o SOURCE -t ext4,vfat; bootctl status 2>/dev/null | grep 'Secure Boot:'"); printf '%s\n' "$out"
  keeps_nothing "$out"
  expect "it sees all disks" "$out" '^disks: 4$'
  expect "Secure Boot is on" "$out" 'Secure Boot: enabled (user)'
  if printf '%s\n' "$out" | grep -a -q -e '^/dev/sd'; then die "it uses a disk"; fi
  sum=$(run "sha256sum /usr/bin/gpg") || die "cannot read a program"
  monitor "device_del usb-stick"; sleep 5
  # Without what the kernel remembers, it reads the program again.
  [ "$(run "echo 3 > /proc/sys/vm/drop_caches; sha256sum /usr/bin/gpg")" = "$sum" ] || die "a program is not the same without the stick"
  expect "the stick is gone" "$(run "echo disks: \$(ls /sys/block | grep -c ^sd)")" '^disks: 3$'
  run "/usr/lib/canaveral-os/health" >/dev/null || die "it is not healthy without the stick"
  echo "ok: it keeps running without the stick"
  turn_off
  [ "$before" = "$(digest stick) $(digest installed) $(digest memory) $(digest blank)" ] || die "a disk changed"
  echo "ok: no disk changed"
}

disk() {
  step "disk: a disk with the data, and another one with the same names"
  fresh; mirror_stop; rm -rf "$work/mirror"; mirror_start
  disk_from 1/canaveral_1.raw other; disk_from 1/canaveral-memory-disk_1.raw own 1024
  other=$(digest other)
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -nic user,model=rtl8139 -device virtio-scsi-pci $(scsi other 2) $(scsi own 1)
  booted 1 0
  where='for m in /var /efi; do ls $m >/dev/null; cat /sys/dev/block/$(findmnt -rn -o MAJ:MIN -t ext4,vfat $m)/../device/vpd_pg80 | tr -dc "a-z "; findmnt -rn -o TARGET,FSTYPE -t ext4,vfat $m; done; df -B1M --output=size /var | tail -n 1'
  out=$(run "$facts; $where; ls -1 /efi/EFI/Linux"); printf '%s\n' "$out"
  in_memory "$out"
  expect "the data is on the disk that it started from" "$out" '^own */var ext4$'
  expect "and so is the boot partition" "$out" '^own */efi vfat$'
  [ "$(printf '%s\n' "$out" | grep -x ' *[0-9]*' | tr -d ' ')" -gt 1500 ] || die "the data did not get the rest of the disk"
  echo "ok: the data gets the rest of the disk"
  run "echo node-state-survives > /var/lib/canaveral-marker" >/dev/null || die "cannot write to /var"
  follow_by_hand dev
  publish 2; update
  expect "release 2 has three tries" "$(run "ls -1 /efi/EFI/Linux")" '^canaveral_2+3-0\.efi$'
  reboot_node; booted 2 "$reboot_off"
  blessed 2
  out=$(run "ls -1 /efi/EFI/Linux; cat /var/lib/canaveral-marker"); printf '%s\n' "$out"
  expect "release 2 works" "$out" '^canaveral_2\.efi$'
  expect "the data survived the update" "$out" '^node-state-survives$'
  publish 3; update
  reboot_node; off=$reboot_off
  booted 2 "$off"
  [ "$(node_log "$node" "$off" | grep -a -c "Kernel command line: .*canaveral.release=3 ")" = 3 ] || die "release 3 did not get three tries"
  out=$(run "ls -1 /efi/EFI/Linux; cat /var/lib/canaveral-marker"); printf '%s\n' "$out"
  expect "release 3 has no tries left" "$out" '^canaveral_3+0-3\.efi$'
  expect "the data survived the failed update" "$out" '^node-state-survives$'
  turn_off
  [ "$(digest other)" = "$other" ] || die "the other disk changed"
  echo "ok: the other disk did not change"
}

packs() {
  step "packs: an update without a driver pack that the machine uses"
  fresh; mirror_stop; rm -rf "$work/mirror"; mirror_start
  sh "$(dirname "$0")/memory.sh" 1 network storage >/dev/null
  disk_from 1/canaveral-memory-disk_1.raw own
  sh "$(dirname "$0")/memory.sh" 1 >/dev/null
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -device virtio-scsi-pci $(scsi own 1)
  booted 1 0
  expect "it knows its packs" "$(run "echo packs: \$(cat /var/lib/canaveral-os/memory-packs)")" '^packs: network storage$'
  run "echo node-state-survives > /var/lib/canaveral-marker" >/dev/null || die "cannot write to /var"
  follow_by_hand dev
  publish 2; update
  reboot_node; off=$reboot_off
  booted 1 "$off"
  expect "release 2 does not pass without one" "$(node_log "$node" "$off")" 'canaveral-health: FAIL: this release has no driver pack storage, which this machine uses'
  out=$(run "ls -1 /efi/EFI/Linux; cat /var/lib/canaveral-marker"); printf '%s\n' "$out"
  expect "release 2 has no tries left" "$out" '^canaveral_2+0-3\.efi$'
  expect "the data survived" "$out" '^node-state-survives$'

  step "packs: go back to a release with fewer driver packs"
  fresh; mirror_stop; rm -rf "$work/mirror"; mirror_start
  disk_from 1/canaveral-memory-disk_1.raw own
  sh "$(dirname "$0")/memory.sh" 2 network storage >/dev/null
  publish 2
  sh "$(dirname "$0")/memory.sh" 2 >/dev/null
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -device virtio-scsi-pci $(scsi own 1)
  booted 1 0
  follow_by_hand dev
  update
  reboot_node; booted 2 "$reboot_off"
  blessed 2
  expect "it learns the new pack" "$(run "echo packs: \$(cat /var/lib/canaveral-os/memory-packs)")" '^packs: network storage$'
  run "systemctl start canaveral-os-go-back.service" >/dev/null || die "the machine does not go back"
  reboot_node; booted 1 "$reboot_off"
  blessed 1
  expect "release 1 works again" "$(run "ls -1 /efi/EFI/Linux")" '^canaveral_1\.efi$'
  expect "and it knows only its own packs" "$(run "echo packs: \$(cat /var/lib/canaveral-os/memory-packs)")" '^packs: network$'
}

# The machine says TEXT, does nothing else, and tries again.
does_not_start() {
  node_wait "$node" "$1" 0 "$boot_limit" || die "the machine does not say what is wrong"
  node_wait "$node" "It tries again in a minute" 0 10 || die "the machine does not say what it does"
  again=$(log_size "$node")
  node_wait "$node" "Kernel command line: " "$again" 150 || die "the machine does not try again"
  node_wait "$node" "$1" "$again" "$boot_limit" || die "it starts the second time"
  if node_log "$node" 0 | grep -a -e 'canaveral-health: ' -e 'Started.*canaveral-core'; then die "the machine starts"; fi
  echo "ok: it says '$1' and does not start"
  node_stop "$node"; sleep 1
}

missing() {
  step "missing: the data partition is gone"
  fresh
  disk_from 1/canaveral_1.raw other; disk_from 1/canaveral-memory-disk_1.raw own; disk_from 1/canaveral-memory-usb_1.raw stick
  sfdisk --quiet --delete "$dir/own.raw" 3
  before="$(digest other) $(digest own) $(digest stick)"
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -device virtio-scsi-pci $(scsi other 2) $(scsi own 1) -device qemu-xhci $(usb_stick stick 3)
  does_not_start "this machine cannot find its data"
  [ "$before" = "$(digest other) $(digest own) $(digest stick)" ] || die "a disk changed"
  echo "ok: no disk changed"
}

boot_partition() { echo "$dir/$1.raw@@$(($(sfdisk -J "$dir/$1.raw" | jq '.partitiontable.partitions[0].start') * 512))"; }
addon() {
  for left in '' canaveral.state=disk "canaveral.state=disk systemd.mount-extra=tmpfs:/var:tmpfs:mode=0755"; do
    step "addon: the disk only says '$left'"
    fresh
    disk_from 1/canaveral-memory-disk_1.raw own
    esp=$(boot_partition own)
    mdel -i "$esp" ::/loader/addons/state.addon.efi
    if [ -n "$left" ]; then
      ukify build --secureboot-private-key="$keys/boot.key" --secureboot-certificate="$keys/boot.crt" \
        --cmdline="$left" --output="$dir/part.addon.efi" >/dev/null
      mcopy -i "$esp" "$dir/part.addon.efi" ::/loader/addons/state.addon.efi
    fi
    # shellcheck disable=SC2046 # several options
    node_bare "$node" -nic user,model=virtio-net-pci -device virtio-scsi-pci $(scsi own 1)
    does_not_start "this machine does not know where its data is"
  done
  step "addon: the disk with the data has the option of a stick"
  fresh
  disk_from 1/canaveral-memory-disk_1.raw own; disk_from 1/canaveral-memory-usb_1.raw stick
  mcopy -i "$(boot_partition stick)" ::/loader/addons/state.addon.efi "$dir/stick.addon.efi"
  mcopy -o -i "$(boot_partition own)" "$dir/stick.addon.efi" ::/loader/addons/state.addon.efi
  # shellcheck disable=SC2046 # several options
  node_bare "$node" -nic user,model=virtio-net-pci -device virtio-scsi-pci $(scsi own 1)
  does_not_start "this machine would start without its data"
  step "addon: the release as it is, over the network"
  fresh
  network_start canaveral-memory_1.efi
  does_not_start "this machine does not know where its data is"
}

# Without Secure Boot nobody checks the signature. The kernel still notices damage.
damaged() {
  step "damaged: a changed block in the boot file, without Secure Boot"
  fresh
  image=$(ls "$releases"/1/*root-"$lab_arch".raw)
  block=$(dump.erofs --path=/usr/bin/gpg -e "$image" | sed -n 's/^ *0: .*: *\([0-9]*\)\.\..*/\1/p')
  [ -n "$block" ] || die "cannot find a program in the system"
  node -e '
    const { readFileSync, writeFileSync } = require("node:fs");
    const [image, from, to, block] = process.argv.slice(1);
    const system = readFileSync(image), boot = readFileSync(from);
    const start = boot.indexOf(system.subarray(1024, 8192)) - 1024;
    if (start < 0) throw new Error("the boot file does not hold the system");
    writeFileSync(to, boot.fill(0, start + Number(block), start + Number(block) + 4096));
  ' "$image" "$releases/1/canaveral-memory-net_1.efi" "$releases/1/damaged.efi" "$block"
  network_start damaged.efi
  node_wait "$node" "canaveral-health: " 0 "$boot_limit" || die "the machine says nothing about its health"
  rm "$releases/1/damaged.efi"
  # The kernel complains at the same moment, and then its messages can land in
  # the middle of this line. This puts the two halves together again.
  said=$(node_log "$node" 0 | awk '
    match($0, /.\[ *[0-9]+\.[0-9]+\] /) { printf "%s", substr($0, 1, RSTART); cut = 1; next }
    cut && /^\[ *[0-9]+\.[0-9]+\] / { next }
    { cut = 0; print }')
  expect "it notices the damage" "$said" 'canaveral-health: FAIL: the system partition is damaged or was changed'
}

rejoin() {
  step "rejoin: a machine without a disk joins a cluster"
  # How such a machine gets its code is up to the server that it starts from.
  fresh
  cluster_start || die "the test cluster does not start"
  network_start canaveral-memory-net_1.efi; booted 1 0
  joins
  known=$(cluster_cli node list | jq -c '.items[] | select(.name == "diskless") | {id, version, incarnation: .cluster.incarnation}'); echo "$known"
  id=$(echo "$known" | jq -r .id)
  step "rejoin: it loses its power, and comes back with nothing"
  node_stop "$node"
  cluster_cli node remove "$id" --version "$(cluster_cli node show "$id" | jq .version)" --force >/dev/null || die "cannot take the old one out"
  rm -f "$dir/serial.sock"
  cp "$lab_vars" "$dir/vars.fd"
  network_start canaveral-memory-net_1.efi; booted 1 0
  joins --node-id "$id" --previous-incarnation "$(echo "$known" | jq .incarnation)"
  now=$(cluster_cli node list | jq -c '.items[] | select(.name == "diskless") | {id, state: .cluster.state, incarnation: .cluster.incarnation}'); echo "$now"
  [ "$(echo "$now" | jq -r '"\(.id) \(.incarnation)"')" = "$id $(($(echo "$known" | jq .incarnation) + 1))" ] || die "it is not the same node"
  echo "ok: it is the same node again"
}
joins() { # joins [OPTIONS]
  code=$(cluster_cli join-token create --name diskless | jq -r .joinString)
  run "systemctl stop canaveral-core.service; rm -rf /var/lib/canaveral-core/*; (umask 077; printf '%s\n' '$code' > /run/code); systemd-run --quiet --wait --pipe --collect --uid=canaveral-core -p StateDirectory=canaveral-core -p StateDirectoryMode=0700 /usr/lib/canaveral-core/canaverald --output json join --system --name diskless $* < /run/code; r=\$?; rm /run/code; echo; systemctl start canaveral-core.service && [ \$r = 0 ]" ||
    die "the machine cannot join"
  for _ in $(seq 60); do [ "$(cluster_node diskless)" != active ] || break; sleep 1; done
  expect "the machine is in the cluster" "$(cluster_node diskless)" '^active$'
  run "systemctl is-active canaveral-core.service" || die "the daemon does not run"
}

size() {
  step "size: how much memory it needs"
  fresh
  network_start canaveral-memory-net_1.efi; booted 1 0
  run "sleep 20; grep -E '^(MemTotal|MemAvailable|Shmem|Slab):' /proc/meminfo; findmnt -rn -b -o SIZE /; df -B1M --output=used /run | tail -n 1"
  least=
  for memory in 1024 768 640 576 512 448 384 320 256; do
    fresh
    network_start canaveral-memory-net_1.efi
    if ! (boot_limit=90 booted 1 0) 2>/dev/null; then echo "$memory MB is not enough"; break; fi
    least=$memory
    echo "$memory MB is enough: $(run "grep MemAvailable /proc/meminfo" | tr -s ' ')"
  done
  [ -n "$least" ] || die "it does not start with 1024 MB"
  memory=2048
  echo "ok: it needs $least MB"
}

# Waits until the machine is off.
turn_off() {
  later "systemctl poweroff"
  for _ in $(seq 180); do [ -f "$dir/qemu.pid" ] && kill -0 "$(cat "$dir/qemu.pid")" 2>/dev/null || return 0; sleep 1; done
  die "the machine does not turn off"
}

for name in "$@"; do
  case $name in
    network|usb|disk|packs|missing|addon|damaged|rejoin|size) node=memory-$name; "$name"; node_stop "$node" ;;
    *) echo "unknown step: $name" >&2; exit 2 ;;
  esac
done
step "PASS: $*"
