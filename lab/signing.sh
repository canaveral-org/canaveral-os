#!/bin/sh
# Tries to make a machine run something that the holders of the keys did not
# sign, and then replaces those keys. Run inside the lab after:
#   build.sh 1; build.sh 2; signing.sh build
# All keys are made for this trial.
set -eu
here=$(dirname "$0")
. "$here/lib.sh"
node=signing
. "$here/steps.sh"
dir=$(node_dir "$node")
make_keys=$here/../tools/signing/make-keys.sh
old_keys=$keys
new_keys=$work/new-keys

# From release 4 on, the boot key and the key of the dev list are new ones.
if [ "${1:-}" = build ]; then
  rm -rf "$new_keys"
  cp -a "$old_keys" "$new_keys"
  sh "$make_keys" replace boot "$new_keys"
  sh "$make_keys" replace dev "$new_keys"
  for version in 4 5; do CANAVERAL_OS_KEYS=$new_keys sh "$here/build.sh" "$version"; done
  exit
fi

cleanup() { node_stop "$node"; mirror_stop; }
trap cleanup EXIT
trap 'exit 130' INT TERM
cleanup
rm -rf "$dir" "$work/mirror" "$work/other-keys"
mkdir -p "$dir"
mkdir -m 700 "$dir/monitor"
sh "$make_keys" make "$work/other-keys"
node_install "$node"
mirror_start

# Change one bit in the middle of FILE.
flip() {
  node -e 'const fs = require("node:fs"), file = fs.openSync(process.argv[1], "r+"), byte = Buffer.alloc(1);
    const middle = Math.floor(fs.fstatSync(file).size / 2);
    fs.readSync(file, byte, 0, 1, middle); byte[0] ^= 1; fs.writeSync(file, byte, 0, 1, middle);' "$1"
}
refused() { # refused "what" "what the machine says about it"
  if try_update; then die "accepted: $1
$update_out"; fi
  expect "refused: $1" "$update_out" "$2"
  out=$(run "ls /efi/EFI/Linux /dev/disk/by-partlabel")
  if printf '%s\n' "$out" | grep -q '_2'; then die "a part of release 2 is there: $out"; fi
}

step "1. start release 1 on a machine without keys"
node_start "$node" -monitor "unix:$dir/monitor/sock,server=on,wait=off"
booted 1 0
expect "Secure Boot is on after the first start" "$(run "bootctl status")" 'Secure Boot: enabled (user)'
follow_by_hand dev

step "2. offer release 2 in ways that the machine has to refuse"
publish 2
folder=$(track_folder dev)
rm "$folder/SHA256SUMS.gpg"
refused "a list without a signature" "the update list is not signed"
nobody="nobody who may publish for the dev track signed the update list"
sign dev
printf '%064d  more\n' 0 >> "$folder/SHA256SUMS"
refused "a list that changed after it was signed" "$nobody"
sign dev "$work/other-keys/list-dev.key"
refused "a list signed with a key that the machine does not know" "$nobody"
sign dev "" 2026-01-01
refused "a list from long ago" "the update list was valid until 2026-01-01"
publish 2 nightly
rm -r "$folder"
cp -r "$(track_folder nightly)" "$folder"
refused "the list of the nightly track" "the update list has no release for the dev track"
rm -r "$folder"
publish 2 stable
sign stable "$old_keys/list-dev.key"
follow_by_hand stable
refused "a stable list signed with the dev key" "nobody who may publish for the stable track signed the update list"
follow_by_hand dev
for part in "root-$lab_arch.raw" "root-$lab_arch-verity.raw" "boot-$lab_arch.efi"; do
  publish 2
  flip "$folder/canaveral-dev_2.$part"
  refused "a changed $part" "Release 2 could not be installed"
done

step "3. change the boot file of release 2 after its installation"
publish 2
update
# A changed boot file never starts, so the machine ends up on release $1. The
# firmware can stop at its menu after it refused a file. Someone then turns the
# machine off and on.
refuses_to_start() {
  reboot_node; off=$reboot_off
  for resets in 0 1 2 3 4; do
    [ "$resets" = 0 ] || monitor system_reset
    if node_wait "$node" "canaveral-health: OK release $1" "$off" 90 2>/dev/null; then break; fi
  done
  booted "$1" "$off"
  [ "$(starts "$2" "$off")" = 0 ] || die "release $2 started with a changed boot file"
  echo "ok: the firmware refuses $3 (someone restarted the machine $resets times)"
  node_log "$node" "$off" | grep -a -i 'denied\|violation\|refused\|failed to' | sort | uniq -c | head -n 10
}
boot=/efi/EFI/Linux/canaveral_2
run "cp $boot+3-0.efi /var/lib/good.efi && sed -i 's/ panic=10/ panic=11/' $boot+3-0.efi && grep -q panic=11 $boot+3-0.efi && sync" >/dev/null ||
  die "cannot change the boot file"
refuses_to_start 1 2 "a boot file with other options"
cp "$releases/2/canaveral_2.efi" "$work/mirror/other.efi"
sbattach --remove "$work/mirror/other.efi"
sbsign --key "$work/other-keys/boot.key" --cert "$work/other-keys/boot.crt" --output "$work/mirror/other.efi" "$work/mirror/other.efi"
run "rm $boot*.efi && /usr/lib/systemd/systemd-pull raw --direct --verify=no http://10.0.2.2:$mirror_port/other.efi $boot+3-0.efi && sync" ||
  die "cannot replace the boot file"
refuses_to_start 1 2 "a boot file signed with a key that it does not know"
run "rm $boot*.efi && mv /var/lib/good.efi $boot+3-0.efi && sync" >/dev/null || die "cannot put the boot file back"
reboot_node; off=$reboot_off
booted 2 "$off"
blessed 2

step "4. leave unsigned files on the disk for the next start"
# A folder and a pack that systemd would put over /usr, and settings next to the
# boot file that would start a service. The bind mount shows what lies on the disk
# below other mounts.
evil=/run/disk/lib/extensions/evil/usr/lib
run "mkdir -p /run/disk && mount --bind /var /run/disk && mkdir -p $evil/extension-release.d && echo ID=_any > $evil/extension-release.d/extension-release.evil && touch $evil/evil && umount /run/disk" >/dev/null ||
  die "cannot leave an extension"
mkdir -p "$work/evil/usr/lib/extension-release.d"
echo ID=_any > "$work/evil/usr/lib/extension-release.d/extension-release.canaveral-evil_2"
touch "$work/evil/usr/lib/evil"
rm -f "$work/mirror/evil.raw"
mkfs.erofs --quiet "$work/mirror/evil.raw" "$work/evil"
printf '[Service]\nExecStart=/bin/true\n' |
  systemd-creds encrypt --with-key=null --name=systemd.extra-unit.evil.service - "$work/mirror/evil.cred"
fetch="/usr/lib/systemd/systemd-pull raw --direct --verify=no http://10.0.2.2:$mirror_port"
run "mkdir -p /efi/loader/credentials /var/lib/canaveral-os/driver-packs && $fetch/evil.raw /var/lib/canaveral-os/driver-packs/canaveral-evil_2.raw && $fetch/evil.cred /efi/loader/credentials/systemd.extra-unit.evil.service.cred && sync" >/dev/null ||
  die "cannot leave a pack and settings"
reboot_node; off=$reboot_off
booted 2 "$off"
out=$(run "ls -d /usr/lib/evil; systemctl cat evil.service; ls /run/extensions /run/credentials/*; true")
if printf '%s\n' "$out" | grep -q '^/usr/lib/evil\|^ExecStart=/bin/true'; then die "the machine uses unsigned files: $out"; fi
echo "ok: the machine uses no unsigned files from its disk"

step "5. change the system that runs"
# The kernel keeps checksums that it has read. Let it read them again from the disk.
run "echo 0 > /sys/module/dm_bufio/parameters/retain_bytes" >/dev/null || die "cannot change how many checksums the kernel keeps"
bytes=$(wc -c < "$folder/canaveral-dev_2.root-$lab_arch.raw")
checksums=$(wc -c < "$folder/canaveral-dev_2.root-$lab_arch-verity.raw")
read_all="echo 3 > /proc/sys/vm/drop_caches; sleep 1; cat /dev/mapper/root > /dev/null"
run "$read_all" >/dev/null || die "the system partition is not readable"
for part in "canaveral_2 $((bytes / 8192))" "canaveral-verity_2 $((checksums / 8192))"; do
  at="bs=4096 count=1 conv=notrunc,fsync"
  name=${part% *} block=${part#* }
  if run "dd if=/dev/canaveral/$name of=/run/block skip=$block $at; dd if=/dev/zero of=/dev/canaveral/$name seek=$block $at; $read_all; r=\$?; dd if=/run/block of=/dev/canaveral/$name seek=$block $at; (exit \$r)" >/dev/null; then
    die "nobody notices a change to $name"
  fi
  # It can take the kernel a moment to forget the changed block.
  tries=0
  until run "$read_all" >/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 10 ] || die "the system partition stays unreadable"
  done
  echo "ok: one changed block of $name is noticed when it is read"
done
run "journalctl -k -q -o cat | grep -a -m 4 'verity:.*corrupted'" || die "the log says nothing about the changes"

step "6. change release 4 before its first start"
publish 4
update
boot=/efi/EFI/Linux/canaveral_4
bytes=$(wc -c < "$folder/canaveral-dev_4.root-$lab_arch.raw")
checksums=$(wc -c < "$folder/canaveral-dev_4.root-$lab_arch-verity.raw")
run "head -c $bytes /dev/canaveral/canaveral_4 > /var/lib/slot && head -c $checksums /dev/canaveral/canaveral-verity_4 > /var/lib/checksums" ||
  die "cannot keep a copy of release 4"
falls_back() {
  reboot_node; off=$reboot_off
  booted 2 "$off"
  [ "$(starts 4 "$off")" = 3 ] || die "expected 3 starts of release 4"
  if node_log "$node" "$off" | grep -a -q "canaveral-health: OK release 4"; then die "release 4 passed its check"; fi
  echo "ok: release 4 falls back with $1"
  run "mv $boot+0-3.efi $boot+3-0.efi && sync" >/dev/null || die "cannot try release 4 again"
}
# The first block of the program that starts everything else. When systemd
# cannot start that, it offers a shell.
start=$(dump.erofs --path=/usr/lib/systemd/systemd -e "$folder/canaveral-dev_4.root-$lab_arch.raw" | sed -n 's/^ *0: .*: *\([0-9]*\)\.\..*/\1/p')
[ "$((${start:-1} % 4096))" = 0 ] || die "cannot find systemd in release 4"
change() { run "dd if=$1 of=/dev/canaveral/canaveral_4 bs=4096 skip=$2 seek=$3 count=1 conv=notrunc,fsync" || die "cannot change release 4"; }
change /dev/zero 0 "$((start / 4096))"
falls_back "a system that cannot start"
if node_log "$node" "$off" | grep -a -q 'fallback shell'; then die "the machine offered a shell"; fi
expect "it noticed that before it handed over" "$(node_log "$node" "$off")" 'Failed to start initrd-switch-root.service'
change /var/lib/slot "$((start / 4096))" "$((start / 4096))"
change /dev/zero 0 "$((bytes / 8192))"
falls_back "one changed block"
run "for part in canaveral canaveral-verity; do cat /dev/canaveral/\${part}_2 > /dev/canaveral/\${part}_4; done; sync" 300 || true
falls_back "the complete system of release 2 and its checksums"
run "cat /var/lib/slot > /dev/canaveral/canaveral_4 && cat /var/lib/checksums > /dev/canaveral/canaveral-verity_4 && rm /var/lib/slot /var/lib/checksums && sync" ||
  die "cannot repair release 4"

step "7. move to new keys through the update to release 4"
reboot_node; off=$reboot_off
booted 4 "$off"
blessed 4
expect "Secure Boot is on with the new boot key" "$(run "bootctl status")" 'Secure Boot: enabled (user)'
keys=$new_keys
publish 4
sign dev "$old_keys/list-dev.key"
if try_update; then die "release 4 accepts the old key"; fi
expect "the old key no longer counts" "$update_out" "$nobody"
sign dev "$new_keys/offline/list-spare.key"
try_update || die "release 4 does not accept the spare key: $update_out"
expect "the spare key counts" "$update_out" "Release 4 is the newest"
publish 5
update
reboot_node; off=$reboot_off
booted 5 "$off"
blessed 5
rm "$(track_folder dev)"/canaveral-dev_5.*
sign dev
try_update || die "release 5 cannot look for updates: $update_out"
expect "an older release is not installed" "$update_out" "The newest release of the dev track is 4, older than 5"
if run "ls /efi/EFI/Linux" | grep -q 'canaveral_5+'; then die "release 5 goes back to release 4"; fi
publish 5 stable
follow_by_hand stable
try_update || die "release 5 does not accept the stable key: $update_out"
expect "the stable key counts for the stable track" "$update_out" "Release 5 is the newest"

step "PASS"
