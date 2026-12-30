#!/bin/sh
# Prototype acceptance of the encrypted data, run inside the lab VM after:
#   build.sh 1; medium.sh 1
# It needs swtpm and cryptsetup. A machine with a security chip is installed and
# restarts without help. Its disk then moves to another machine, which cannot
# read it before somebody brings the recovery key.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-encryption-1}
. "$(dirname "$0")/steps.sh"
# shellcheck disable=SC2034 # for machine.sh
tpm=yes target_size=8G
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"
secret='only this machine can read this'

step "1. start a machine with a security chip from the medium"
machine_new
machine_start
wait_for_medium 0
jq -c '.machine | {tpm, secureBoot}' "$dir/seen.json"
expect "it has a chip" "$(jq .machine.tpm "$dir/seen.json")" '^true$'
expect "Secure Boot is on" "$(jq .machine.secureBoot "$dir/seen.json")" '^true$'
boot_console 1
expect "the medium closes the chip too" "$(run "cat /sys/class/tpm/tpm0/pcr-sha256/15")" '[1-9A-F]'
registers() { run "cd /sys/class/tpm/tpm0/pcr-sha256 && grep . 7 12 13 15"; }
registers
plan TARGET; refused no_recovery_key "a machine with a chip but without encryption"

step "2. install it"
recovery_key > "$dir/recovery-key"
# Nobody has the private halves of these two.
first="ed25519 $(printf '%042d' 1)A= first" second="ed25519 $(printf '%042d' 2)A= second"
plan TARGET ".data.new.operatorKeys = [\"$first\"]"
off=$(log_size "$node")
carry_out
booted 1 "$off"
identified "$first"
key=$(tail -n 1 "$dir/said" | jq -r .machineKey)
[ "$(node_log "$node" "$off" | grep -a -c "Kernel command line: ")" = 1 ] || die "the machine started more than once"
encrypted() {
  out=$(run "cat /run/canaveral-os/encrypted; findmnt -rn -o SOURCE,FSTYPE /var; udevadm info --query=property --property=ID_FS_TYPE --value /dev/canaveral/canaveral-var; df -B1M --output=size /var | tail -n 1")
  printf '%s\n' "$out"
  expect "the machine says that its data is encrypted" "$out" '^yes$'
  expect "the partition is encrypted" "$out" '^crypto_LUKS$'
  expect "the machine uses what is in it" "$out" '^/dev/mapper/canaveral-state ext4$'
}
# A disk of somebody who knows the ids of the target. It passes for the disk that
# the machine started from, and has a partition with the name of the opened data.
decoy() {
  _table=$(sfdisk -J "$dir/target.raw")
  _of() { echo "$_table" | jq -r --arg name "$1" ".partitiontable.partitions[] | select(.name == \$name) | .$2"; }
  truncate -s 256M "$dir/decoy.raw"
  printf '%s\n' 'label: gpt' "size=32M, type=$(_of esp type), uuid=$(_of esp uuid), name=boot" \
    "size=32M, type=$(_of canaveral_1 type), name=decoy" 'size=128M, type=L, name=state' | sfdisk -q "$dir/decoy.raw"
  mkfs.ext4 -q -E "offset=$(($(sfdisk -J "$dir/decoy.raw" | jq '.partitiontable.partitions[2].start') * 512))" "$dir/decoy.raw" 128M
}
encrypted
run "echo '$secret' > /var/lib/canaveral-marker && sync" || die "cannot write to the data"
id=$(run "cat /var/lib/canaveral-os/machine-id")
out=$(run "SYSTEMD_CRYPTSETUP_USE_TOKEN_MODULE=0 systemd-cryptsetup attach again /dev/canaveral/canaveral-var - tpm2-device=auto,headless=true 2>&1; test ! -e /dev/mapper/again" 60) ||
  die "the chip gives the key away after the start"
# Not for another reason, such as a missing file: that would prove nothing.
expect "the chip refuses" "$out" 'No TPM2 metadata matching the current system state'
echo "ok: after the start the chip gives nobody the key"
turn_off
# Without the medium, which the firmware of this machine always starts first.
mv "$dir/stick.raw" "$dir/stick.away"
decoy
off=$(log_size "$node")
machine_start -drive "if=none,id=decoy,format=raw,file=$dir/decoy.raw" -device usb-storage,drive=decoy,serial=DECOY
booted 1 "$off"
encrypted
run "test -b /dev/canaveral/decoy" || die "the disk of somebody else does not pass for the one of this machine, so it proves nothing"
run "udevadm trigger --settle --action=change /dev/disk/by-partlabel/state && test /dev/canaveral/state -ef /dev/mapper/canaveral-state" ||
  die "a partition of somebody else takes the name of the opened data"
echo "ok: a partition of somebody else cannot take the place of the opened data"
expect "the data is still there" "$(run "cat /var/lib/canaveral-marker")" "$secret"
if grep -a -q -F -f "$dir/recovery-key" "$dir/serial.log" ||
  run "journalctl --no-pager | grep -q -F '$(cat "$dir/recovery-key")'"; then die "the recovery key is in a log"; fi
echo "ok: the recovery key is in no log"
turn_off

step "3. put its disk in another machine"
if grep -a -q -F "$secret" "$dir/target.raw"; then die "the disk shows its data"; fi
echo "ok: the disk alone does not show the data"
rm -r "$dir/tpm"
cp "$lab_vars" "$dir/vars.fd"
off=$(log_size "$node")
machine_start
node_wait "$node" "this machine cannot unlock its data" "$off" "$boot_limit" || die "the machine does not say what is wrong"
if node_log "$node" "$off" | grep -a -q 'canaveral-health: OK'; then die "the other machine starts"; fi
echo "ok: the other machine says that it cannot unlock the data"
node_stop "$node"

step "4. open it with the recovery key"
partition=$(sfdisk -J "$dir/target.raw" | jq -c '.partitiontable.partitions[] | select(.name == "canaveral-var")')
loop=$(losetup --find --show --read-only --offset "$(($(echo "$partition" | jq .start) * 512))" \
  --sizelimit "$(($(echo "$partition" | jq .size) * 512))" "$dir/target.raw")
opens() { cryptsetup open --readonly --test-passphrase --key-file "$1" "$loop"; }
recovery_key > "$dir/wrong-key"
right=0; opens "$dir/recovery-key" || right=$?
wrong=0; opens "$dir/wrong-key" 2>/dev/null || wrong=$?
losetup --detach "$loop"
[ "$right" = 0 ] || die "the recovery key does not open the data"
[ "$wrong" != 0 ] || die "any key opens the data"
echo "ok: only the recovery key opens the data"

step "5. install the other machine from the medium, and keep the data"
mv "$dir/stick.away" "$dir/stick.raw"
off=$(log_size "$node")
machine_start
wait_for_medium "$off"
expect "the medium recognises the data" "$(jq -c '.disks[] | select(.id | contains("TARGET")) | .state.encrypted' "$dir/seen.json")" '^true$'
before=$(digest "$dir/target.raw")
keep OTHER; refused nothing_to_keep "keeping the data of a blank disk"
keep TARGET; refused no_recovery_key "keeping encrypted data without a key"
keep TARGET "$(cat "$dir/wrong-key")"; refused wrong_recovery_key "a wrong recovery key"
[ "$before" = "$(digest "$dir/target.raw")" ] || die "a refused order changed the disk"
echo "ok: the disk is unchanged"
keep TARGET "$(cat "$dir/wrong-key")" "$(cat "$dir/recovery-key")"
jq --arg key "$second" '.data.keep.operatorKeys = [$key]' "$dir/plan.json" > "$dir/plan.new"
mv "$dir/plan.new" "$dir/plan.json"
off=$(log_size "$node")
carry_out
booted 1 "$off"
identified "$second"
[ "$(tail -n 1 "$dir/said" | jq -r .machineKey)" = "$key" ] || die "it got another key"
encrypted
expect "the data is still there" "$(run "cat /var/lib/canaveral-marker")" "$secret"
[ "$(run "cat /var/lib/canaveral-os/machine-id")" = "$id" ] || die "it became another machine"
[ "$(run "ls -1 /var/lib/canaveral-os/driver-packs")" = canaveral-network_1.raw ] || die "it has other driver packs than it needs"
[ "$(sfdisk -J "$dir/target.raw" | jq -c '[.partitiontable.partitions[].name] | sort')" = \
  '["_empty","_empty","canaveral-var","canaveral-verity_1","canaveral_1","esp"]' ] || die "the disk has other partitions than before"
echo "ok: it is the same machine with a new system"
turn_off
rm "$dir/stick.raw"
off=$(log_size "$node")
machine_start; booted 1 "$off"
encrypted
run "! systemctl --failed --no-legend --plain | grep ." ||
  die "a service failed: $(run "journalctl -b -o cat --no-pager -p warning | tail -n 30")"

step "PASS"
