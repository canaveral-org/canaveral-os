#!/bin/sh
# Prototype acceptance of the installer, run inside the lab VM after:
#   build.sh 1; medium.sh 1
# A blank machine starts from the install medium. The other side of the link is
# this script. It chooses a disk, and the machine installs itself, restarts and
# runs from that disk. Nobody touches the console of the machine before that.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-setup-1}
. "$(dirname "$0")/steps.sh"
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"

step "1. start a blank machine from the medium"
machine_new
printf 'somebody else' | dd of="$dir/other.raw" conv=notrunc status=none
target=$(digest "$dir/target.raw"); other=$(digest "$dir/other.raw")
machine_start
wait_for_medium 0
jq -c '.machine, (.disks[] | {id, name, model, bytes, connection, refused, blank: .contents.blank})' "$dir/seen.json"
expect "the medium cannot be chosen" "$(jq -r '.disks[] | select(.id | contains("STICK")) | .refused' "$dir/seen.json")" 'started from it'
expect "the machine names the pack it needs" "$(jq -c .machine.driverPacks "$dir/seen.json")" '^\["network"\]$'

step "2. refuse whatever was not approved"
"$client" prepare "$dir/stranger"
[ -z "$("$client" find "$dir/stranger" 192.0.2.255)" ] || die "the machine answers somebody who does not know its medium"
echo "ok: only somebody who knows the medium can find the machine"
cp "$dir/keys/medium.json" "$dir/stranger/medium.json"
if "$client" look "$dir/stranger" "$address" >/dev/null 2>&1; then die "a stranger gets an answer"; fi
echo "ok: somebody without the operator's key learns nothing about it"
plan STICK; refused disk_refused "the medium itself"
plan OTHER; refused not_erased "a disk with something on it"
plan TARGET '.disk.contents = "0000"'; refused disk_changed "a disk that changed"
plan TARGET '.machine = "0000"'; refused machine_changed "another machine"
plan TARGET '.start = "0000"'; refused restarted "an approval from an earlier start"
[ "$target" = "$(digest "$dir/target.raw")" ] && [ "$other" = "$(digest "$dir/other.raw")" ] || die "a refused plan changed a disk"
echo "ok: both disks are unchanged"

step "3. install"
plan TARGET
off=$(log_size "$node")
"$client" install "$dir/keys" "$address" "$dir/plan.json" || die "the installation failed"
booted 1 "$off"
[ "$(node_log "$node" "$off" | grep -a -c "Kernel command line: ")" = 1 ] || die "the machine started more than once"
out=$(partitions)
printf '%s\n' "$out"
[ "$(printf '%s\n' "$out" | grep -c '/usb[0-9]*/')" = 0 ] || die "the machine still uses the medium"
out=$(run "ls -1 /var/lib/canaveral-os/driver-packs; ls -l /var/lib/canaveral-os; grep -Ex '[0-9a-f]{32}' /var/lib/canaveral-os/machine-id; ls /usr/lib/canaveral-setup 2>&1; df -B1M --output=size /var | tail -n 1; cat /run/canaveral-os/encrypted")
printf '%s\n' "$out"
expect "it has the network pack" "$out" '^canaveral-network_1.raw$'
[ "$(printf '%s\n' "$out" | grep -c '^canaveral-.*_1.raw$')" = 1 ] || die "it has driver packs that it does not need"
[ "$(run "set -- /sys/class/net/e*; echo \$#")" = 2 ] || die "the pack does not work"
expect "a machine without a security chip says that it is not encrypted" "$out" '^no$'
expect "also on its console" "$(node_log "$node" "$off")" 'warning: the data of this machine is not encrypted'
expect "the installer stayed behind" "$out" "cannot access '/usr/lib/canaveral-setup'"
[ "$other" = "$(digest "$dir/other.raw")" ] || die "the installation changed the other disk"
echo "ok: the other disk is unchanged"

step "4. look at the disk"
turn_off
cp --sparse=always "$dir/stick.raw" "$dir/stick.away"
sfdisk --verify "$dir/target.raw" || die "the partition table is damaged"
ids() { sfdisk -J "$1" | jq -r '.partitiontable | .id, .partitions[].uuid'; }
for id in $(ids "$dir/target.raw"); do
  case " $(ids "$dir/stick.raw" | tr '\n' ' ')" in *" $id "*) die "the disk shares the id $id with the medium" ;; esac
done
echo "ok: the disk has ids of its own"

step "5. install again from the medium, and keep the data"
off=$(log_size "$node")
rm "$dir/stick.raw"
machine_start
booted 1 "$off"
run "echo 'node-state-survives' > /var/lib/canaveral-marker && touch /var/lib/canaveral-os/driver-packs/canaveral-network_0.raw && sync" || die "cannot write to the data"
turn_off
cp --sparse=always "$dir/stick.away" "$dir/stick.raw"
# The other disk becomes a copy with the same ids. Its data was in use when the
# copy was made, and leads to the boot files of the medium.
start=$(sfdisk -J "$dir/target.raw" | jq '.partitiontable | .sectorsize * (.partitions[] | select(.name == "canaveral-var") | .start)')
rm "$dir/other.raw"
cp --sparse=always "$dir/target.raw" "$dir/copy.raw"
mkdir "$dir/copy"
mount -t ext4 -o "loop,offset=$start" "$dir/copy.raw" "$dir/copy"
rm -r "$dir/copy/lib/canaveral-os/driver-packs"
ln -s /efi/EFI/Linux "$dir/copy/lib/canaveral-os/driver-packs"
exec 8> "$dir/copy/deleted-while-open"
rm "$dir/copy/deleted-while-open"
sync -f "$dir/copy"
cp --sparse=always "$dir/copy.raw" "$dir/other.raw"
exec 8>&-
umount "$dir/copy"
rm "$dir/copy.raw"
other=$(digest "$dir/other.raw")
# On the first disk everybody can change the settings, as when another system wrote it.
mount -t ext4 -o "loop,offset=$start" "$dir/target.raw" "$dir/copy"
echo "ed25519 $(printf '%042d' 1)A= somebody" > "$dir/copy/lib/canaveral-os/operator-keys"
chown -R 1000:1000 "$dir/copy/lib/canaveral-os"
chmod -R 777 "$dir/copy/lib/canaveral-os"
umount "$dir/copy"
off=$(log_size "$node")
# It stays off after the installation, because each start gives the settings to root too.
machine_start -action reboot=shutdown
wait_for_medium "$off"
keep OTHER; refused unusable_data "data that leads out of its disk"
keep TARGET
target=$(digest "$dir/target.raw")
refused unusable_data "a list of operators that everybody could change"
[ "$target" = "$(digest "$dir/target.raw")" ] || die "the refusal changed the disk"
operator="ed25519 $(printf '%042d' 2)A= me"
jq --arg key "$operator" '.data.keep.operatorKeys = [$key]' "$dir/plan.json" > "$dir/plan.new"
mv "$dir/plan.new" "$dir/plan.json"
off=$(log_size "$node")
"$client" install "$dir/keys" "$address" "$dir/plan.json" || die "the installation failed"
for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || break; sleep 1; done
[ ! -f "$dir/qemu.pid" ] || die "the machine does not restart after the installation"
mount -t ext4 -o "ro,loop,offset=$start" "$dir/target.raw" "$dir/copy"
out=$(cd "$dir/copy/lib/canaveral-os" && stat -c '%a %u' . driver-packs machine-id machine-key operator-keys | sort -u | tr '\n' ' ')
list=$(cat "$dir/copy/lib/canaveral-os/operator-keys")
umount "$dir/copy"
expect "only root can change the settings on the disk" "$out" '^600 0 755 0 $'
[ "$list" = "$operator" ] || die "somebody else can still reach the machine directly"
machine_start
booted 1 "$off"
out=$(run "cat /var/lib/canaveral-marker; ls -1 /var/lib/canaveral-os/driver-packs")
printf '%s\n' "$out"
expect "the data is still there" "$out" '^node-state-survives$'
[ "$(printf '%s\n' "$out" | grep -c '^canaveral-')" = 1 ] || die "it has driver packs that it does not need"
[ "$other" = "$(digest "$dir/other.raw")" ] || die "the installation changed the other disk"

step "PASS"
