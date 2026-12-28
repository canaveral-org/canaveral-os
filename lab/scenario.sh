#!/bin/sh
# Prototype acceptance, run inside the lab VM after:
#   build.sh 1; build.sh 2; build.sh 3 --broken
# Checks that release 1 boots, that an update to 2 trial-boots and is blessed,
# and that release 3, which fails its health probe, rolls back to 2. Before
# that, driver packs of both releases get damaged and one is missing.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-node-1}
. "$(dirname "$0")/steps.sh"
dir=$(node_dir "$node")
[ "$mirror_port" = 8080 ] || { echo "the image's sysupdate transfers expect the mirror on port 8080" >&2; exit 2; }
echo "releases: $releases"

cleanup() { node_stop "$node"; mirror_stop; }
trap cleanup EXIT
trap 'exit 130' INT TERM

node_stop "$node"; mirror_stop
rm -rf "$dir" "$work/mirror"; mkdir -p "$dir"
node_install "$node"
mirror_start

# Check the actual DHCPv4 client ID on each boot, even when the server would
# happily hand out another address. The core image has a driver for one of the
# two Ethernet adapters. The network pack adds the other.
adapters=1
check_lease() {
  run "(set -- /sys/class/net/e*; [ \$# = $adapters ] || exit 1; for nic do id=\$(cat \$nic/ifindex); mac=\$(tr -d : <\$nic/address); [ \${#mac} = 12 ] && grep -iqx CLIENTID=01\$mac /run/systemd/netif/leases/\$id || exit 1; done)" >/dev/null ||
    die "expected $adapters Ethernet adapters, each with a DHCPv4 lease that identifies it"
  check_registry_inputs user
}

step "1. install and boot release 1"
# A second disk holds the same release, like a USB stick that stays in the
# machine. It has the same partition names but ids of its own.
cp --sparse=always "$dir/disk.raw" "$dir/other.raw"
for part in 1 2 3 4; do sfdisk -q --part-uuid "$dir/other.raw" "$part" "$(cat /proc/sys/kernel/random/uuid)"; done
# QEMU's monitor resets the machine and presses its power button. Only the owner may use it.
mkdir -m 700 "$dir/monitor"
node_start "$node" -netdev user,id=pack,net=10.0.3.0/24 -device rtl8139,netdev=pack \
  -drive "if=none,id=other,format=raw,file=$dir/other.raw" -device virtio-blk-pci,drive=other,bootindex=2 \
  -monitor "unix:$dir/monitor/sock,server=on,wait=off"
booted 1 0
check_disk() {
  out=$(run "ls /efi >/dev/null; findmnt -rn -o SOURCE -t erofs,ext4,vfat /; findmnt -rn -o SOURCE /var; findmnt -rn -o SOURCE -t vfat /efi; ls -d /sys/class/block/vda4")
  [ "$(printf '%s\n' "$out" | grep -c '^/dev/sda[1-4]$')" = 3 ] || die "the system also uses the other disk: $out"
  expect "the system uses only the disk it started from" "$out" '^/sys/class/block/vda4$'
}
check_disk
check_lease
out=$(run "grep IMAGE_VERSION /usr/lib/os-release; findmnt -n -o PARTLABEL /; findmnt -n -o PARTLABEL /var; findmnt -n -o OPTIONS / | tr , '\n' | grep -x ro; echo timers: \$(systemctl show -P UnitFileState systemd-sysupdate.timer systemd-sysupdate-reboot.timer | sort -u); ls /efi/EFI/Linux")
echo "$out"
expect "release 1 runs" "$out" 'IMAGE_VERSION="1"'
expect "root is slot canaveral_1" "$out" '^canaveral_1$'
expect "root is read-only" "$out" '^ro$'
expect "/var is the state partition" "$out" '^canaveral-var$'
expect "automatic updates are off" "$out" "^timers: disabled$"
run "echo node-state-survives > /var/lib/canaveral-marker" >/dev/null || die "cannot write /var"

step "2. install the network and storage driver packs"
publish 1
for name in network storage; do
  run "/usr/lib/systemd/systemd-pull raw --direct --verify=no http://10.0.2.2:8080/canaveral-${name}_1.raw /var/lib/extensions/canaveral-${name}_1.raw" ||
    die "cannot download the $name pack"
done
# An update that systemd starts looks for new packs first. This one gets no
# further than that, because the lab does not sign its releases.
run "[ ! -e /run/sysupdate.d ] && systemctl start systemd-sysupdate.service; while systemctl -q is-active systemd-sysupdate.service; do sleep 1; done; ls /run/sysupdate.d/driver-network.feature.d/installed.conf" >/dev/null ||
  die "an update does not look for new packs"
run "systemctl restart systemd-sysext.service canaveral-driver-packs.service && systemctl restart systemd-networkd-wait-online.service" ||
  die "cannot install the driver pack"
adapters=2
check_lease
check_pack() {
  out=$(run "ls -1 /usr/lib/extension-release.d /var/lib/extensions; ls -l /sys/class/net/e*/device/driver")
  echo "$out"
  expect "the pack of release $1 is active" "$out" "extension-release.canaveral-network_$1\$"
  [ "$(printf '%s\n' "$out" | grep -c extension-release.canaveral-network)" = 1 ] || die "more than one network pack is active"
  expect "the storage pack of release $1 is active" "$out" "extension-release.canaveral-storage_$1\$"
  expect "its driver runs the second adapter" "$out" '/8139'
}
check_pack 1

step "3. restart with a damaged driver pack"
# The new file replaces the old one, because the running system still reads that.
run "(cd /var/lib && { head -c 4096 /dev/zero; tail -c +4097 extensions/canaveral-network_1.raw; } > damaged && mv damaged extensions/canaveral-network_1.raw && sync)" >/dev/null ||
  die "cannot damage the driver pack"
reboot_node; off=$reboot_off
booted 1 "$off"
log=$(node_log "$node" "$off")
expect "the damaged pack is reported" "$log" "canaveral-driver-packs: warning: canaveral-network_1 is damaged and set aside"
expect "the machine lacks its drivers" "$log" "canaveral-health: warning: driver pack network is not active"
[ "$(printf '%s\n' "$log" | grep -a -c "Kernel command line: ")" = 1 ] || die "the working release restarted"
echo "ok: a release that already worked stays up"
adapters=1
check_lease
out=$(run "ls -1 /usr/lib/extension-release.d")
expect "the other pack still loads" "$out" '^extension-release\.canaveral-storage_1$'

step "4. update to release 2, first with a missing and a damaged pack"
# With a version 9 root slot image too, only the UKI's name keeps version 9 out.
decoy canaveral-ram_9.efi "canaveral_9.root-$lab_arch.raw"
publish 2
update
out=$(run "ls /efi/EFI/Linux")
expect "release 2 staged with 3 tries" "$out" 'canaveral_2+3-0\.efi'
run "mv /efi/EFI/Linux/canaveral_2+3-0.efi /efi/EFI/Linux/canaveral_2+1-0.efi && (cd /var/lib && mv extensions/canaveral-network_2.raw extensions/canaveral-storage_2.raw . && cp canaveral-storage_2.raw extensions/ && dd if=/dev/zero of=extensions/canaveral-storage_2.raw bs=4096 seek=1000 count=1 conv=notrunc && sync)" >/dev/null ||
  die "the update brought no new copy of the damaged pack"
reboot_node; off=$reboot_off
node_wait "$node" "canaveral-health: FAIL: driver pack network is not active" "$off" 900 || die "release 2 started without its driver pack"
booted 1 "$off"
expect "damage in the middle of a pack is noticed" "$(node_log "$node" "$off")" "canaveral-driver-packs: warning: canaveral-storage_2 is damaged and set aside"
out=$(run "ls /efi/EFI/Linux")
expect "a release without its pack falls back" "$out" 'canaveral_2+0-1\.efi'
run "mv /efi/EFI/Linux/canaveral_2+0-1.efi /efi/EFI/Linux/canaveral_2+3-0.efi && mv /var/lib/canaveral-network_2.raw /var/lib/canaveral-storage_2.raw /var/lib/extensions/ && sync" >/dev/null ||
  die "cannot put the driver packs back"
reboot_node; off=$reboot_off
booted 2 "$off"
adapters=2
blessed 2
check_disk
check_lease
check_pack 2
out=$(run "grep IMAGE_VERSION /usr/lib/os-release; findmnt -n -o PARTLABEL /; ls /efi/EFI/Linux; cat /var/lib/canaveral-marker")
echo "$out"
expect "release 2 runs" "$out" 'IMAGE_VERSION="2"'
expect "root is slot canaveral_2" "$out" '^canaveral_2$'
expect "release 2 blessed" "$out" 'canaveral_2\.efi'
expect "/var kept across the update" "$out" '^node-state-survives$'

step "5. update to release 3, which fails its probe"
publish 3
update
out=$(run "ls /efi/EFI/Linux")
expect "release 3 staged with 3 tries" "$out" 'canaveral_3+3-0\.efi'
# Reset the machine without a shutdown, as a power cut does. It loses what it
# had not written to the disk yet, and that must not include the new release.
off=$(log_size "$node"); echo system_reset | socat -t 2 - "UNIX-CONNECT:$dir/monitor/sock" >/dev/null
node_wait "$node" "canaveral-health: FAIL" "$off" 900 || die "release 3 never ran its probe"
echo "release 3 failed its probe; waiting for its tries to run out"
booted 2 "$off"
check_lease
check_pack 2
log=$(node_log "$node" "$off")
boots=$(printf '%s\n' "$log" | grep -a -c "Kernel command line: root=/dev/canaveral/canaveral_3 " || true)
fails=$(printf '%s\n' "$log" | grep -a -c "canaveral-health: FAIL" || true)
echo "release 3: $boots boots, $fails failed probes"
[ "$boots" -eq 3 ] || die "expected 3 boots of release 3, saw $boots"
[ "$fails" -eq 3 ] || die "expected 3 failed probes, saw $fails"
out=$(run "grep IMAGE_VERSION /usr/lib/os-release; findmnt -n -o PARTLABEL /; ls /efi/EFI/Linux; cat /var/lib/canaveral-marker")
echo "$out"
expect "fell back to release 2" "$out" 'IMAGE_VERSION="2"'
expect "release 3 marked bad" "$out" 'canaveral_3+0-3\.efi'
expect "/var kept across the rollback" "$out" '^node-state-survives$'

step "6. start release 3 again, now with a damaged system partition"
run "mv /efi/EFI/Linux/canaveral_3+0-3.efi /efi/EFI/Linux/canaveral_3+3-0.efi && dd if=/dev/zero of=/dev/disk/by-partlabel/canaveral_3 bs=1M count=1 conv=fsync && sync" >/dev/null ||
  die "cannot damage release 3"
reboot_node; off=$reboot_off
booted 2 "$off"
log=$(node_log "$node" "$off")
boots=$(printf '%s\n' "$log" | grep -a -c "Kernel command line: root=/dev/canaveral/canaveral_3 " || true)
[ "$boots" -eq 3 ] || die "expected 3 boots of the damaged release, saw $boots"
printf '%s\n' "$log" | grep -a -q "canaveral-health: FAIL" && die "the damaged release reached its probe"
echo "ok: fell back to release 2 from early boot"

step "7. press the power button"
# The journal writes to the console itself. A reader of it would be stopped first.
run "mkdir -p /run/systemd/journald.conf.d && printf '[Journal]\nForwardToConsole=yes\n' > /run/systemd/journald.conf.d/console.conf && systemctl restart systemd-journald.service" ||
  die "cannot show the log on the console"
off=$(log_size "$node")
echo system_powerdown | socat -t 2 - "UNIX-CONNECT:$dir/monitor/sock" >/dev/null
node_wait "$node" "Power key pressed" "$off" 60 || die "the system does not notice the power button"
for _ in $(seq 180); do
  [ -f "$dir/qemu.pid" ] || break
  sleep 1
done
[ ! -f "$dir/qemu.pid" ] || die "the power button does not turn the machine off"
echo "ok: the power button turns the machine off"

step "8. start with a USB stick that holds the same copy as the disk"
before=$(sha256sum < "$dir/disk.raw")
cp --sparse=always "$releases/1/canaveral_1.raw" "$dir/stick.raw"
rm -f "$dir"/serial.* "$dir/monitor/sock"
node_start "$node" -device qemu-xhci -drive "if=none,id=stick,format=raw,file=$dir/stick.raw" \
  -device usb-storage,drive=stick,bootindex=0 -monitor "unix:$dir/monitor/sock,server=on,wait=off"
node_wait "$node" "type canaveral.disk=usb and a space" 0 600 || die "the machine does not say that it cannot tell the disks apart"
off=$(log_size "$node")
# Do what the message says. The boot loader looks for a key for only 0.1 seconds,
# so hold the space bar like a keyboard does, which repeats the key.
rm -f "$dir/release"
while [ ! -e "$dir/release" ]; do printf ' '; sleep 0.03; done | socat -t 1 - "UNIX-CONNECT:$dir/serial.sock" >/dev/null &
echo system_reset | socat -t 2 - "UNIX-CONNECT:$dir/monitor/sock" >/dev/null
node_wait "$node" "Reboot Into Firmware" "$off" 120 || { touch "$dir/release"; die "the boot menu does not show"; }
touch "$dir/release"; sleep 3
for keys in e 'canaveral.disk=usb ' '\r'; do
  printf "$keys" | socat -t 3 - "UNIX-CONNECT:$dir/serial.sock" >/dev/null
done
node_wait "$node" "Kernel command line: *canaveral.disk=usb root=" "$off" 120 || die "the boot menu did not take the choice"
booted 1 "$off"
out=$(run "for m in / /var /efi; do ls \$m >/dev/null; d=\$(findmnt -rn -o SOURCE -t erofs,ext4,vfat \$m); (cd /sys/class/block/\${d##*/} && pwd -P); done") || die "cannot tell which disks the system uses: $out"
[ "$(printf '%s\n' "$out" | grep -c '/usb[0-9]*/')" = 3 ] || die "the system also uses the other disk: $out"
[ "$before" = "$(sha256sum < "$dir/disk.raw")" ] || die "the start from the stick changed the disk"
echo "ok: the choice in the boot menu starts from the stick only"

step "PASS"
